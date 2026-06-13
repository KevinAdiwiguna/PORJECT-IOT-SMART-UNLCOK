#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <Keypad.h>

const char* ssid = "NAMA_WIFI_KAMU";
const char* password = "PASSWORD_WIFI_KAMU";

const String serverUrl = "http://192.168.1.5:3000/api/door";

// ==========================================
// KONFIGURASI PIN PERANGKAT KERAS (GPIO)
// ==========================================
const int RELAY_PIN = 2; // Pin GPIO yang terhubung ke modul Relay Solenoid

// Konfigurasi Keypad 4x4
const byte ROWS = 4;
const byte COLS = 4;
char keys[ROWS][COLS] = {
  {'1','2','3','A'},
  {'4','5','6','B'},
  {'7','8','9','C'},
  {'*','0','#','D'}
};
byte rowPins[ROWS] = {13, 12, 14, 27}; // Sesuaikan dengan pin GPIO ESP32 kamu
byte colPins[COLS] = {26, 25, 33, 32}; // Sesuaikan dengan pin GPIO ESP32 kamu

Keypad keypad = Keypad(makeKeymap(keys), rowPins, colPins, ROWS, COLS);

// Variabel Penampung
String inputPin = "";
unsigned long lastPollingTime = 0;
const unsigned long pollingInterval = 2000; // Cek status ke server setiap 2 detik

void setup() {
  Serial.begin(115200);
  pinMode(RELAY_PIN, OUTPUT);
  digitalWrite(RELAY_PIN, LOW); // Default: Terkunci (Relay OFF)

  // Koneksi ke WiFi
  WiFi.begin(ssid, password);
  Serial.print("Menghubungkan ke WiFi");
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.println("\nWiFi Terhubung!");
  Serial.print("IP ESP32: ");
  Serial.println(WiFi.localIP());
}

void loop() {
  // 1. MEMPROSES INPUT KEYPAD FISIK
  char key = keypad.getKey();
  if (key) {
    if (key == '#') { // Tombol '#' digunakan sebagai ENTER
      if (inputPin.length() > 0) {
        Serial.println("\nMengirim PIN ke server: " + inputPin);
        verifyPinToServer(inputPin);
        inputPin = ""; // Reset tampungan PIN setelah dikirim
      }
    } else if (key == '*') { // Tombol '*' digunakan sebagai CANCEL/RESET
      inputPin = "";
      Serial.println("\nInput PIN direset.");
    } else {
      inputPin += key;
      Serial.print("*"); // Sembunyikan karakter asli di serial monitor demi keamanan
    }
  }

  // 2. POLLING STATUS DARI SERVER (Setiap 2 Detik)
  if (millis() - lastPollingTime >= pollingInterval) {
    lastPollingTime = millis();
    if (WiFi.status() == WL_CONNECTED) {
      checkDoorStatus();
    }
  }
}

// ==========================================
// FUNGSI 1: VERIFIKASI PIN (POST REQUEST)
// ==========================================
void verifyPinToServer(String pin) {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("Koneksi WiFi terputus!");
    return;
  }

  HTTPClient http;
  http.begin(serverUrl + "/verify-pin");
  http.addHeader("Content-Type", "application/json");

  // Membuat JSON body menggunakan ArduinoJson
  StaticJsonDocument<200> doc;
  doc["pin"] = pin;
  String requestBody;
  serializeJson(doc, requestBody);

  int httpResponseCode = http.POST(requestBody);

  if (httpResponseCode > 0) {
    String response = http.getString();
    Serial.println("Respon Server: " + response);

    StaticJsonDocument<200> jsonResponse;
    deserializeJson(jsonResponse, response);

    bool success = jsonResponse["success"];
    if (!success) {
      Serial.println("❌ PIN Salah atau Mode Lock Terus Aktif!");
    }
  } else {
    Serial.print("Error saat POST: ");
    Serial.println(httpResponseCode);
  }
  http.end();
}

void checkDoorStatus() {
  HTTPClient http;
  http.begin(serverUrl + "/status");

  int httpResponseCode = http.GET();

  if (httpResponseCode == 200) {
    String response = http.getString();

    StaticJsonDocument<200> doc;
    deserializeJson(doc, response);

    bool isOpened = doc["isOpened"];
    bool alwaysLocked = doc["alwaysLocked"];

    if (alwaysLocked) {
      Serial.println("[STATUS] Mode LOCK TERUS aktif.");
      digitalWrite(RELAY_PIN, LOW); // Paksa kunci fisik tetap mati
    } else {
      if (isOpened) {
        Serial.println("[STATUS] Pintu Terbuka (Relay ON)");
        digitalWrite(RELAY_PIN, HIGH); // Aktifkan relay untuk membuka solenoid pintu
      } else {
        Serial.println("[STATUS] Pintu Terkunci (Relay OFF)");
        digitalWrite(RELAY_PIN, LOW);  // Matikan relay untuk mengunci kembali
      }
    }
  }
  http.end();
}
