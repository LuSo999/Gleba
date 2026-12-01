# Gleba 🧊

Aplikace pro evidenci potravin v lednici, mrazáku a spíži: naskenuješ EAN, vyfotíš nebo zadáš datum spotřeby a Gleba ti včas připomene, co je potřeba sníst. Domácnost sdílíš s ostatními.

- **Platformy:** Android (primárně) + web (PWA, použitelné i na iOS)
- **Technologie:** Flutter, Firebase (Auth, Firestore, Hosting, FCM, Cloud Functions), ML Kit
- **Jazyky:** čeština, angličtina

## Dokumentace
- [Specifikace](docs/specifikace.md): co aplikace umí a proč
- [Datový model](docs/datovy-model.md): struktura Firestore a bezpečnostní pravidla
- [Zdroje dat](docs/zdroje-dat.md): odkud bereme informace o produktech a trvanlivosti
- [Plán vývoje](docs/plan.md): fáze a pořadí prací

## Vývoj

```bash
flutter pub get
flutter run -d chrome     # web
flutter run               # připojený Android telefon
flutter test              # testy
```

Dokud není nastavený Firebase, aplikace běží v **ukázkovém režimu**: přihlásí se kýmkoli, data drží jen v paměti a předvyplní ukázkovou lednici.

### Struktura
```
lib/
  domain/   čistá logika bez závislostí – modely, čtení GS1 kódů a dat z OCR,
            tabulka trvanlivostí, pravidla upozornění (vše pokryto testy)
  data/     Firestore, Open Food Facts, ukázkový (in-memory) backend
  ui/       obrazovky, lednice s animacemi, téma
  l10n/     překlady CZ/EN (.arb)
firestore.rules   bezpečnostní pravidla
```

### Napojení na Firebase
1. Ve [Firebase konzoli](https://console.firebase.google.com) založte projekt.
2. **Authentication** → zapněte poskytovatele *Google* a *E-mail/heslo*.
3. **Firestore Database** → vytvořte databázi (region `eur3` nebo `europe-west3`).
4. Lokálně:
   ```bash
   npm install -g firebase-tools
   dart pub global activate flutterfire_cli
   firebase login
   flutterfire configure --project=<ID-projektu> --platforms=android,web
   ```
   Tím se přepíše `lib/firebase_options.dart` a aplikace se sama přepne z ukázkového režimu na Firebase.
5. Do `.firebaserc` doplňte ID projektu a nasaďte pravidla a web:
   ```bash
   firebase deploy --only firestore
   flutter build web && firebase deploy --only hosting
   ```
6. Pro přihlášení Googlem na Androidu přidejte do Firebase SHA-1 otisk podpisového klíče
   (`cd android && ./gradlew signingReport`).
7. V `lib/config.dart` upravte `kWebAppUrl` na adresu z Firebase Hosting (kvůli odkazům v pozvánkách).

### Podpis Android aplikace
- **Ladicí klíč** (APK z GitHubu) je jen v GitHub Secrets: `GLEBA_DEBUG_KEYSTORE_BASE64` a `GLEBA_DEBUG_KEYSTORE_PASSWORD` (alias `androiddebugkey`). Každé sestavení na GitHubu tak má stejný otisk a funguje přihlášení Googlem. Otisky registrované ve Firebase:
  - SHA-1 `0A:7F:09:27:5B:69:2D:AC:F0:2F:CE:7B:AE:6F:4A:15:F0:B4:70:9C`
  - SHA-256 `83:C1:C8:AA:0F:23:29:5D:1D:4C:05:40:4E:7C:49:69:AE:88:08:71:99:A6:66:7D:77:D3:B1:AB:71:31:1C:E5`
  Lokální sestavení používají standardní `~/.android/debug.keystore`; pro přihlášení Googlem přidejte jeho otisk do Firebase.
- Pro vydání na Google Play vytvoříme samostatný **produkční klíč**, který do repozitáře nikdy nepatří (GitHub Secrets).

### Upozornění (server)
Upozornění posílá server (`functions/`, Cloud Functions v regionu `europe-west3`): každých 15 minut projde položky, použije pravidla každého uživatele a pošle push do jeho telefonů (FCM). Telefon nic neplánuje, jen zobrazí zprávu s tlačítky Snězeno / Vyhozeno / Zítra.

```bash
cd functions && npm ci && npm test          # testy plánovače (časová pásma, tichý režim, odložení…)
cd firestore-tests && npm ci && npm test    # testy bezpečnostních pravidel v emulátoru (potřebuje Javu)
```

### Nasazení serveru
Nasazuje GitHub Action **Deploy to Firebase** při každé změně v `main` (nebo ručně v záložce Actions): web na Firebase Hosting (https://gleba-e9a60.web.app), Cloud Functions a pravidla Firestore. Potřebuje jednorázově tajný klíč:
1. [Google Cloud konzole → IAM → Service accounts](https://console.cloud.google.com/iam-admin/serviceaccounts?project=gleba-e9a60) → **Create service account** (např. `github-deploy`).
2. Role: **Editor** (Upravovatel). Pro osobní projekt nejjednodušší varianta; nasazení funkcí potřebuje přístup k Cloud Functions, Cloud Build, Artifact Registry, Cloud Scheduler a Firestore.
3. U účtu → **Keys** → **Add key** → **JSON** → stáhne se soubor.
4. GitHub → repozitář → **Settings → Secrets and variables → Actions → New repository secret**: název `FIREBASE_SERVICE_ACCOUNT`, hodnota = celý obsah JSON souboru. Soubor pak smažte.

### API: co je potřeba sníst (jen čtení)
`GET https://gleba-e9a60.web.app/api/expiring?days=3` vrátí potraviny jedné domácnosti, kterým do `days` dnů (0–30, výchozí 3) končí datum spotřeby, **včetně už prošlých**. Je určené pro ranní přehled a domácí kiosk, přihlášení do aplikace nepotřebuje.

- Funkce `expiring` (`functions/src/expiring.ts`, region `europe-west3`, max. 2 instance), na Hostingu přes rewrite `/api/expiring`.
- **Token** (jen pro čtení) se posílá hlavičkou `Authorization: Bearer <token>`, nebo parametrem `?token=<token>` pro klienty, kteří neumí hlavičky.
- Token platí jen pro **jednu domácnost**. Token i ID domácnosti jsou v Secret Manageru (`EXPIRING_API_TOKEN`, `EXPIRING_API_HOUSEHOLD`), v repozitáři nejsou.
- Vrací jen aktivní položky (ne snězené, vyhozené, smazané ani sloučené) s datem. `expiresOn` a `daysLeft` jsou kalendářní dny v `Europe/Prague`. Řazení: datum, pak název.
- `location`: `lednice` / `mrazák` / `spíž` / `jinde` (podle umístění položky).
- Chyby: `400 {"error":"invalid_days"}`, `401 {"error":"unauthorized"}`, `405 {"error":"method_not_allowed"}`, `500 {"error":"internal"}`.
- Hlavičky: `Content-Type: application/json; charset=utf-8`, `Cache-Control: private, max-age=300`, CORS `*` bez credentials.

```bash
curl "https://gleba-e9a60.web.app/api/expiring?days=3&token=$TOKEN"
curl -H "Authorization: Bearer $TOKEN" "https://gleba-e9a60.web.app/api/expiring?days=3"
```

```json
{"generatedAt":"2026-12-05T06:00:00+01:00","timezone":"Europe/Prague","days":3,"count":1,
 "items":[{"id":"abc123","name":"Jogurt bílý","quantity":2,"unit":"ks","location":"lednice",
           "expiresOn":"2026-12-04","daysLeft":-1,"expired":true}]}
```

**První nastavení** (jednorázově, před nasazením; jinak nasazení funkcí selže, protože secrets neexistují):
```bash
# 1) ID domácnosti: Firestore → households → dokument, kde je vaše uid v memberIds
printf '%s' '<ID_DOMACNOSTI>' | firebase functions:secrets:set EXPIRING_API_HOUSEHOLD --project gleba-e9a60 --data-file=-
# 2) náhodný token (256 bitů), uložte si ho do správce hesel
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' | tee /dev/tty | firebase functions:secrets:set EXPIRING_API_TOKEN --project gleba-e9a60 --data-file=-
# 3) nasazovací účet z GitHubu (role Editor) neumí měnit IAM secretů → přístup funkce k nim povolte ručně
for s in EXPIRING_API_TOKEN EXPIRING_API_HOUSEHOLD; do
  gcloud secrets add-iam-policy-binding $s --project gleba-e9a60 \
    --member=serviceAccount:420766037857-compute@developer.gserviceaccount.com --role=roles/secretmanager.secretAccessor
done
# 4) token v URL (?token=) se jinak objeví v logu požadavků Cloud Run → vyřadit ty logy
gcloud logging sinks update _Default --project gleba-e9a60 \
  --add-exclusion='name=expiring-requests,filter=resource.type="cloud_run_revision" AND resource.labels.service_name="expiring" AND log_name:"run.googleapis.com%2Frequests"'
```
Pak nasazení jako obvykle: merge do `main` → GitHub Action **Deploy to Firebase** (nasadí funkci i rewrite na Hostingu). Ručně jde jen funkce: `firebase deploy --only functions:expiring --project gleba-e9a60`; rewrite `/api/expiring` potřebuje i nasazení Hostingu, do té doby funguje přímá adresa funkce z výpisu nasazení.

**Výměna tokenu** (bez změny kódu): krok 2 s novým tokenem a pak znovu nasadit funkci (`firebase deploy --only functions:expiring`, nebo v GitHubu Actions → Deploy to Firebase → Run workflow), aby si načetla novou verzi. Starou verzi pak zrušte: `firebase functions:secrets:prune --project gleba-e9a60`. Stejně se mění domácnost (krok 1).

### Příspěvky do Open Food Facts (volitelné)
Produkty, které nikde nebyly a uživatel je zadal, umí Gleba se souhlasem uživatele poslat do [Open Food Facts](https://world.openfoodfacts.org) (jen název, značka, kategorie; nikdy existující produkty nepřepisuje). Posílá je server společným účtem aplikace:
1. Založte na Open Food Facts účet pro aplikaci (např. `gleba-app`) a vyplňte jejich formulář pro používání API.
2. V GitHubu → Settings → Secrets and variables → Actions přidejte `OFF_USER_ID` a `OFF_PASSWORD` (volitelně `OFF_SALT` – libovolný náhodný text).
3. Při příštím nasazení se účet uloží na server (`config/off`, klienti k němu nemají přístup). Bez těchto secrets je funkce vypnutá.
