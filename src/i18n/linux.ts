import type { SupportedLocale } from "./index.js";
import type { LocaleMessages } from "./en.js";

const text: Record<Exclude<SupportedLocale, "es-419">, [string, string]> = {
  "en": [
    "Bridge compresses requests locally. It configures your systemd user session or uses XDG autostart and sets the endpoint in ~/.profile. Turning it off or uninstalling removes these settings.",
    "Sign out of Linux, sign back in and reopen AGY.",
  ],
  "zh-CN": [
    "Bridge 在本机压缩请求，使用当前用户的 systemd 服务。若无用户服务，则通过 XDG 自启动，并在 ~/.profile 设置模型地址。关闭或卸载后自动清理。",
    "请注销并重新登录 Linux 桌面，再打开 AGY。",
  ],
  "zh-TW": [
    "Bridge 在本機壓縮請求，使用目前使用者的 systemd 服務。若無使用者服務，則透過 XDG 自動啟動，並在 ~/.profile 設定模型位址。關閉或解除安裝後會自動清理。",
    "請登出並重新登入 Linux 桌面，再開啟 AGY。",
  ],
  "ja": [
    "Bridge はリクエストをローカルで圧縮します。systemd のユーザーサービスを使います。利用できない場合は XDG で自動起動し、~/.profile に接続先を設定します。オフにするかアンインストールすると設定は削除されます。",
    "Linux からログアウトし、再度ログインして AGY を開いてください。",
  ],
  "ko": [
    "Bridge는 요청을 로컬에서 압축합니다. systemd 사용자 서비스를 사용하며, 사용할 수 없으면 XDG 자동 시작과 ~/.profile에 설정한 모델 주소를 사용합니다. 끄거나 제거하면 설정이 삭제됩니다.",
    "Linux에서 로그아웃한 뒤 다시 로그인하고 AGY를 여세요.",
  ],
  "vi": [
    "Bridge nén yêu cầu trên máy và dùng dịch vụ systemd của người dùng. Nếu không có, Bridge tự khởi động qua XDG và đặt địa chỉ mô hình trong ~/.profile. Tắt hoặc gỡ cài đặt sẽ xóa các thiết lập này.",
    "Đăng xuất khỏi Linux, đăng nhập lại rồi mở AGY.",
  ],
  "fr": [
    "Bridge compresse les requêtes localement et utilise le service utilisateur systemd. À défaut, il démarre via XDG et configure l’adresse du modèle dans ~/.profile. La désactivation ou la désinstallation supprime ces réglages.",
    "Fermez votre session Linux, reconnectez-vous et ouvrez AGY.",
  ],
  "de": [
    "Bridge komprimiert Anfragen lokal und nutzt den systemd-Benutzerdienst. Alternativ nutzt Bridge den XDG-Autostart und trägt die Modelladresse in ~/.profile ein. Beim Ausschalten oder Deinstallieren werden diese Einstellungen entfernt.",
    "Melde dich unter Linux ab und wieder an und öffne AGY.",
  ],
  "es": [
    "Bridge comprime las solicitudes localmente con el servicio de usuario de systemd. Si no está disponible, usa el inicio automático de XDG y configura la dirección del modelo en ~/.profile. Al apagar o desinstalar Bridge se eliminan estos ajustes.",
    "Cierra la sesión de Linux, vuelve a iniciarla y abre AGY.",
  ],
  "it": [
    "Bridge comprime le richieste in locale e usa il servizio utente systemd. Se non è disponibile, usa l’avvio automatico XDG e imposta l’indirizzo del modello in ~/.profile. La disattivazione o la disinstallazione rimuove queste impostazioni.",
    "Esci dalla sessione Linux, accedi di nuovo e apri AGY.",
  ],
  "pt-BR": [
    "O Bridge compacta as solicitações localmente com o serviço de usuário do systemd. Se ele estiver indisponível, usa a inicialização automática do XDG e configura o endereço do modelo em ~/.profile. Desativar ou desinstalar remove essas configurações.",
    "Saia da sessão do Linux, entre novamente e abra o AGY.",
  ],
  "ru": [
    "Bridge сжимает запросы локально с помощью пользовательской службы systemd. Если она недоступна, используется автозапуск XDG, а адрес модели добавляется в ~/.profile. При отключении или удалении эти настройки удаляются.",
    "Выйдите из сеанса Linux, войдите снова и откройте AGY.",
  ],
  "uk": [
    "Bridge стискає запити локально за допомогою служби користувача systemd. Якщо вона недоступна, Bridge використовує автозапуск XDG і додає адресу моделі до ~/.profile. Вимкнення або видалення прибирає ці налаштування.",
    "Вийдіть із сеансу Linux, увійдіть знову й відкрийте AGY.",
  ],
  "pl": [
    "Bridge kompresuje żądania lokalnie i korzysta z usługi użytkownika systemd. Gdy jest niedostępna, używa autostartu XDG i ustawia adres modelu w ~/.profile. Wyłączenie lub odinstalowanie usuwa te ustawienia.",
    "Wyloguj się z systemu Linux, zaloguj się ponownie i otwórz AGY.",
  ],
  "nl": [
    "Bridge comprimeert aanvragen lokaal via de systemd-gebruikersservice. Als die ontbreekt, start Bridge via XDG en stelt het het modeladres in via ~/.profile. Uitschakelen of verwijderen wist deze instellingen.",
    "Meld je af bij Linux, meld je opnieuw aan en open AGY.",
  ],
  "id": [
    "Bridge mengompresi permintaan secara lokal melalui layanan pengguna systemd. Jika tidak tersedia, Bridge memakai mulai otomatis XDG dan mengatur alamat model di ~/.profile. Menonaktifkan atau mencopot pemasangan akan menghapus pengaturan ini.",
    "Keluar dari sesi Linux, masuk kembali, lalu buka AGY.",
  ],
  "th": [
    "Bridge บีบอัดคำขอในเครื่องผ่านบริการผู้ใช้ systemd หากไม่มีบริการนี้ จะเริ่มอัตโนมัติผ่าน XDG และตั้งค่าที่อยู่โมเดลใน ~/.profile เมื่อปิดหรือถอนการติดตั้ง ระบบจะลบการตั้งค่าเหล่านี้",
    "ออกจากระบบ Linux แล้วเข้าสู่ระบบอีกครั้ง จากนั้นเปิด AGY",
  ],
  "tr": [
    "Bridge istekleri yerel olarak sıkıştırır ve systemd kullanıcı hizmetini kullanır. Hizmet yoksa XDG ile otomatik başlar ve model adresini ~/.profile dosyasına ekler. Kapatma veya kaldırma bu ayarları siler.",
    "Linux oturumunu kapatın, yeniden giriş yapın ve AGY’yi açın.",
  ],
  "hi": [
    "Bridge अनुरोधों को स्थानीय रूप से संपीड़ित करता है और systemd उपयोगकर्ता सेवा का उपयोग करता है। सेवा उपलब्ध न होने पर यह XDG से स्वतः शुरू होता है और ~/.profile में मॉडल का पता सेट करता है। बंद या अनइंस्टॉल करने पर ये सेटिंग हट जाती हैं।",
    "Linux से साइन आउट करें, फिर से साइन इन करें और AGY खोलें।",
  ],
  "bn": [
    "Bridge স্থানীয়ভাবে অনুরোধ সংকুচিত করে এবং systemd ব্যবহারকারী পরিষেবা ব্যবহার করে। এটি না থাকলে XDG দিয়ে স্বয়ংক্রিয়ভাবে চালু হয় এবং ~/.profile-এ মডেলের ঠিকানা সেট করে। বন্ধ বা আনইনস্টল করলে সেটিংস মুছে যায়।",
    "Linux থেকে সাইন আউট করে আবার সাইন ইন করুন এবং AGY খুলুন।",
  ],
  "ro": [
    "Bridge comprimă cererile local și folosește serviciul de utilizator systemd. Dacă lipsește, pornește automat prin XDG și setează adresa modelului în ~/.profile. Dezactivarea sau dezinstalarea elimină aceste setări.",
    "Deconectează-te de la Linux, conectează-te din nou și deschide AGY.",
  ],
  "sv": [
    "Bridge komprimerar anrop lokalt och använder systemds användartjänst. Om den saknas startas Bridge automatiskt via XDG och modelladressen anges i ~/.profile. Inställningarna tas bort vid avstängning eller avinstallation.",
    "Logga ut från Linux, logga in igen och öppna AGY.",
  ],
  "cs": [
    "Bridge komprimuje požadavky místně pomocí uživatelské služby systemd. Pokud není dostupná, spouští se přes XDG a nastaví adresu modelu v ~/.profile. Vypnutím nebo odinstalováním se tato nastavení odstraní.",
    "Odhlaste se z Linuxu, znovu se přihlaste a otevřete AGY.",
  ],
  "fi": [
    "Bridge pakkaa pyynnöt paikallisesti systemd-käyttäjäpalvelun avulla. Jos palvelua ei ole, Bridge käynnistyy XDG:n kautta ja asettaa mallin osoitteen tiedostoon ~/.profile. Asetukset poistetaan, kun poistat Bridgen käytöstä tai poistat asennuksen.",
    "Kirjaudu ulos Linuxista ja takaisin sisään. Avaa sitten AGY.",
  ],
  "fil": [
    "Lokal na kino-compress ng Bridge ang mga kahilingan gamit ang serbisyo ng user sa systemd. Kung wala ito, awtomatiko itong magsisimula sa XDG at itatakda ang address ng modelo sa ~/.profile. Aalisin ang mga setting kapag na-off o na-uninstall ito.",
    "Mag-sign out sa Linux, mag-sign in muli, at buksan ang AGY.",
  ],
  "ms": [
    "Bridge memampatkan permintaan secara setempat melalui perkhidmatan pengguna systemd. Jika tiada, Bridge bermula secara automatik melalui XDG dan menetapkan alamat model dalam ~/.profile. Tetapan ini dipadam apabila Bridge dimatikan atau dinyahpasang.",
    "Log keluar daripada Linux, log masuk semula dan buka AGY.",
  ],
  "si": [
    "Bridge ඉල්ලීම් දේශීයව සම්පීඩනය කර systemd පරිශීලක සේවාව භාවිත කරයි. එය නොමැති විට XDG හරහා ස්වයංක්‍රීයව ආරම්භ වී ~/.profile හි මාදිලියේ ලිපිනය සකසයි. අක්‍රිය කළ විට හෝ අස්ථාපනය කළ විට මෙම සැකසුම් ඉවත් වේ.",
    "Linux වෙතින් ඉවත් වී නැවත පිවිස AGY විවෘත කරන්න.",
  ],
  "uz": [
    "Bridge so‘rovlarni mahalliy siqadi va systemd foydalanuvchi xizmatidan foydalanadi. U bo‘lmasa, XDG orqali avtomatik ishga tushadi va model manzilini ~/.profile fayliga yozadi. O‘chirilganda yoki olib tashlanganda bu sozlamalar tozalanadi.",
    "Linux seansidan chiqing, qayta kiring va AGY’ni oching.",
  ],
  "kk": [
    "Bridge сұрауларды жергілікті түрде сығып, systemd пайдаланушы қызметін қолданады. Ол болмаса, XDG арқылы автоматты түрде іске қосылып, модель мекенжайын ~/.profile файлына жазады. Өшіргенде немесе жойғанда осы параметрлер алынады.",
    "Linux сеансынан шығып, қайта кіріңіз де, AGY қолданбасын ашыңыз.",
  ],
};

export function linuxMessages(locale: SupportedLocale, messages: LocaleMessages): LocaleMessages {
  const [bridgeIntro, bridgeRestart] = text[locale === "es-419" ? "es" : locale];
  return {
    ...messages, bridgeIntro, bridgeRestart,
    bridgeDenied: messages.bridgeDenied.replace("Windows", "Linux"),
    bridgeReverted: messages.bridgeReverted.replace("Windows", "Linux"),
  };
}
