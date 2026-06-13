import express from "express";
import { Telegraf } from "telegraf";
import dotenv from "dotenv";
import { prisma } from "./db";

dotenv.config();

const token = process.env.TELEGRAM_BOT_TOKEN || "";
if (!token) {
	console.error("❌ ERROR: TELEGRAM_BOT_TOKEN kosong!");
	process.exit(1);
}

const app = express();
const bot = new Telegraf(token);
const PORT = process.env.PORT || 3000;

app.use(express.json());

async function initConfig() {
	const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });
	if (!config) await prisma.systemConfig.create({ data: { id: 1 } });
}
initConfig();

// Helper untuk broadcast notifikasi ke semua user
async function broadcastToAll(message: string) {
	const users = await prisma.allowedUser.findMany();
	for (const user of users) {
		try {
			await bot.telegram.sendMessage(user.chatId, message);
		} catch (err) {
			console.error(`Gagal kirim pesan ke ${user.chatId}:`, err);
		}
	}
}

// ==========================================
// 1. ENDPOINT UNTUK HARDWARE (ESP32)
// ==========================================

// Fitur Toggle via PIN Fisik
app.post("/api/door/verify-pin", async (req, res) => {
	const { pin } = req.body;
	const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });

	if (!config) return res.status(500).json({ error: "Config tidak ditemukan" });

	// Cek jika mode lock terus aktif
	if (config.isAlwaysLocked) {
		await prisma.doorLog.create({ data: { action: "DENIED_PIN", details: "Akses ditolak: Mode Lock Terus Aktif" } });
		await broadcastToAll("⚠️ Seseorang mencoba memasukkan PIN, tetapi sistem dalam Mode Lock Terus!");
		return res.json({ success: false, message: "Always locked mode active" });
	}

	if (pin === config.doorPin) {
		// Balikkan status pintu (Toggle)
		const newOpenStatus = !config.isOpened;

		await prisma.systemConfig.update({
			where: { id: 1 },
			data: { isOpened: newOpenStatus },
		});

		const actionText = newOpenStatus ? "UNLOCKED_VIA_PIN" : "LOCKED_VIA_PIN";
		const detailsText = newOpenStatus ? "Pintu DIUBAH menjadi TERBUKA via PIN" : "Pintu DIUBAH menjadi TERKUNCI via PIN";
		const telegramText = newOpenStatus ? "🔓 Pintu diubah menjadi [TERBUKA] via PIN fisik." : "🔒 Pintu diubah menjadi [TERKUNCI] via PIN fisik.";

		await prisma.doorLog.create({ data: { action: actionText, details: detailsText } });
		await broadcastToAll(telegramText);

		return res.json({ success: true, isOpened: newOpenStatus });
	} else {
		await prisma.doorLog.create({ data: { action: "WRONG_PIN", details: `Percobaan PIN salah: ${pin}` } });
		await broadcastToAll(`🚨 Peringatan: Percobaan PIN salah dialat! (${pin})`);
		return res.json({ success: false, message: "Wrong PIN" });
	}
});

// Endpoint Polling untuk ESP32 membaca status terbaru
app.get("/api/door/status", async (req, res) => {
	const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });
	res.json({
		alwaysLocked: config?.isAlwaysLocked,
		isOpened: config?.isOpened, // ESP32 membaca ini: jika true maka buka solenoid, jika false maka kunci solenoid
	});
});

// ==========================================
// 2. INTEGRASI TELEGRAM BOT (TOGGLE COMMANDS)
// ==========================================

// Fitur Registrasi User
bot.command("register", async (ctx) => {
	const chatId = ctx.chat.id.toString();
	const name = ctx.from.first_name || "Unknown";

	const totalUsers = await prisma.allowedUser.count();
	const existingUser = await prisma.allowedUser.findUnique({ where: { chatId } });

	if (existingUser) return ctx.reply("Anda sudah terdaftar dalam sistem.");

	if (totalUsers === 0) {
		await prisma.allowedUser.create({ data: { chatId, name } });
		return ctx.reply(`👋 Halo ${name}, Anda berhasil didaftarkan sebagai pemilik pertama sistem!`);
	} else {
		return ctx.reply(`Minta pemilik alat untuk mendaftarkan ID Anda.\nID Anda: ${chatId}`);
	}
});

// Middleware Proteksi Akses
bot.use(async (ctx, next) => {
	const chatId = ctx.chat?.id.toString();
	if (!chatId) return;

	const isAllowed = await prisma.allowedUser.findUnique({ where: { chatId } });
	if (!isAllowed) return ctx.reply("❌ Akses ditolak. Gunakan /register untuk mendaftar.");
	return next();
});

// Fitur Toggle via Telegram Command
bot.command("unlock", async (ctx) => {
	const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });
	if (!config) return ctx.reply("Gagal membaca konfigurasi sistem.");

	if (config.isAlwaysLocked) {
		return ctx.reply("⚠️ Gagal: Mode Lock Terus sedang aktif. Matikan dulu lewat /modelock");
	}

	// Balikkan status pintu (Toggle)
	const newOpenStatus = !config.isOpened;

	await prisma.systemConfig.update({
		where: { id: 1 },
		data: { isOpened: newOpenStatus },
	});

	const sender = ctx.from.first_name;
	const actionText = newOpenStatus ? "UNLOCKED_VIA_TELEGRAM" : "LOCKED_VIA_TELEGRAM";
	const detailsText = `Status pintu diubah oleh ${sender}`;
	const telegramText = newOpenStatus ? `🔓 Pintu diubah menjadi [TERBUKA] secara remote oleh ${sender}.` : `🔒 Pintu diubah menjadi [TERKUNCI] secara remote oleh ${sender}.`;

	await prisma.doorLog.create({ data: { action: actionText, details: detailsText } });
	await broadcastToAll(telegramText);
});

bot.command("adduser", async (ctx) => {
	const args = ctx.message.text.split(" ");
	const targetId = args[1];
	const targetName = args.slice(2).join(" ") || "User Baru";

	if (!targetId) return ctx.reply("Gunakan: /adduser [Chat_ID] [Nama]");

	try {
		await prisma.allowedUser.create({ data: { chatId: targetId, name: targetName } });
		ctx.reply(`✅ Berhasil mendaftarkan ${targetName}.`);
		bot.telegram.sendMessage(targetId, "🎉 Anda telah diberi akses ke sistem pintu pintar!");
	} catch (err) {
		ctx.reply("Gagal menambahkan user. ID mungkin sudah terdaftar.");
	}
});

bot.command("changepin", async (ctx) => {
	const newPin = ctx.message.text.split(" ")[1];
	if (!newPin || newPin.length < 4) return ctx.reply("Gunakan: /changepin [4-6 angka]");

	await prisma.systemConfig.update({ where: { id: 1 }, data: { doorPin: newPin } });
	await prisma.doorLog.create({ data: { action: "PIN_CHANGED", details: `PIN diubah oleh ${ctx.from.first_name}` } });
	await broadcastToAll(`⚙️ PIN Pintu telah diubah oleh ${ctx.from.first_name}.`);
});

bot.command("modelock", async (ctx) => {
	const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });
	const newStatus = !config?.isAlwaysLocked;

	// Jika mode lock diaktifkan, otomatis paksa pintu menjadi terkunci (false)
	await prisma.systemConfig.update({
		where: { id: 1 },
		data: {
			isAlwaysLocked: newStatus,
			isOpened: newStatus ? false : config?.isOpened,
		},
	});

	await prisma.doorLog.create({ data: { action: "MODE_CHANGED", details: `Mode Lock diubah ke ${newStatus}` } });

	const msg = newStatus ? `🔒 Mode LOCK TERUS diaktifkan oleh ${ctx.from.first_name}. Pintu dikunci total.` : `🔓 Mode LOCK TERUS dimatikan oleh ${ctx.from.first_name}. PIN fisik kembali normal.`;
	await broadcastToAll(msg);
});

bot.command("logs", async (ctx) => {
	const logs = await prisma.doorLog.findMany({ take: 10, orderBy: { createdAt: "desc" } });
	if (logs.length === 0) return ctx.reply("Belum ada log.");

	let msg = "📋 *10 Log Aktivitas Terakhir:*\n\n";
	logs.forEach((l: any) => {
		msg += `🔹 [${new Date(l.createdAt).toLocaleTimeString("id-ID")}] *${l.action}*: ${l.details || "-"}\n`;
	});
	ctx.replyWithMarkdown(msg);
});

bot.launch();
app.listen(PORT, () => console.log(`🚀 Server Toggle aktif di port ${PORT}`));
