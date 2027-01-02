/**
 * What the engine writes to a person about their account, in the languages the
 * Studio and the App speak. Plain text: `lib/account-mail.ts` fills the
 * `{placeholders}`, escapes them and draws the HTML. An administrator may replace
 * any of these in Settings.
 */

export const MAIL_LANGUAGES = ['en', 'ro', 'de', 'es', 'fr', 'hu', 'it', 'nl', 'pl'] as const;
export type MailLanguage = (typeof MAIL_LANGUAGES)[number];

export interface MailText {
  subject: string;
  body: string;
}

export const ACCOUNT_MAIL_TEXTS = {
  reset_password: {
    en: {
      subject: 'Reset your password',
      body: 'Hi {email},\n\nTo choose a new password for {site}, open this link:\n\n{link}\n\nIt expires in 1 hour. If you did not ask for it, ignore this message: your password stays as it is.',
    },
    ro: {
      subject: 'Resetează-ți parola',
      body: 'Bună, {email},\n\nCa să alegi o parolă nouă pentru {site}, deschide acest link:\n\n{link}\n\nExpiră în o oră. Dacă nu tu l-ai cerut, ignoră acest mesaj: parola rămâne neschimbată.',
    },
    de: {
      subject: 'Passwort zurücksetzen',
      body: 'Hallo {email},\n\nUm ein neues Passwort für {site} zu wählen, öffnen Sie diesen Link:\n\n{link}\n\nEr läuft in 1 Stunde ab. Wenn Sie ihn nicht angefordert haben, ignorieren Sie diese Nachricht: Ihr Passwort bleibt unverändert.',
    },
    es: {
      subject: 'Restablece tu contraseña',
      body: 'Hola, {email}:\n\nPara elegir una contraseña nueva para {site}, abre este enlace:\n\n{link}\n\nCaduca en 1 hora. Si no lo has pedido, ignora este mensaje: tu contraseña no cambia.',
    },
    fr: {
      subject: 'Réinitialisez votre mot de passe',
      body: 'Bonjour {email},\n\nPour choisir un nouveau mot de passe pour {site}, ouvrez ce lien :\n\n{link}\n\nIl expire dans 1 heure. Si vous ne l’avez pas demandé, ignorez ce message : votre mot de passe reste inchangé.',
    },
    hu: {
      subject: 'Jelszó visszaállítása',
      body: 'Üdv, {email}!\n\nHa új jelszót szeretnél megadni itt: {site}, nyisd meg ezt a hivatkozást:\n\n{link}\n\n1 óra múlva lejár. Ha nem te kérted, hagyd figyelmen kívül ezt az üzenetet: a jelszavad nem változik.',
    },
    it: {
      subject: 'Reimposta la password',
      body: 'Ciao {email},\n\nPer scegliere una nuova password per {site}, apri questo link:\n\n{link}\n\nScade tra 1 ora. Se non l’hai richiesto tu, ignora questo messaggio: la password resta com’è.',
    },
    nl: {
      subject: 'Stel je wachtwoord opnieuw in',
      body: 'Hallo {email},\n\nOpen deze link om een nieuw wachtwoord voor {site} te kiezen:\n\n{link}\n\nDe link verloopt over 1 uur. Heb je dit niet gevraagd, negeer dit bericht dan: je wachtwoord blijft zoals het is.',
    },
    pl: {
      subject: 'Zresetuj hasło',
      body: 'Witaj, {email}!\n\nAby ustawić nowe hasło do {site}, otwórz ten link:\n\n{link}\n\nWygasa za 1 godzinę. Jeśli to nie Twoja prośba, zignoruj tę wiadomość: hasło się nie zmieni.',
    },
  },
  verify_email: {
    en: {
      subject: 'Verify your email',
      body: 'Hi {email},\n\nTo confirm that this address is yours, open this link:\n\n{link}\n\nIt expires in 1 hour. Open it in a browser where you are signed in to this account; if you did not create the account, reset its password instead, and it is yours alone.',
    },
    ro: {
      subject: 'Confirmă adresa de e-mail',
      body: 'Bună, {email},\n\nCa să confirmi că adresa este a ta, deschide acest link:\n\n{link}\n\nExpiră în o oră. Deschide-l într-un browser în care ești autentificat în acest cont; dacă nu tu ai creat contul, resetează-i în schimb parola, iar contul rămâne doar al tău.',
    },
    de: {
      subject: 'E-Mail-Adresse bestätigen',
      body: 'Hallo {email},\n\nUm zu bestätigen, dass diese Adresse Ihnen gehört, öffnen Sie diesen Link:\n\n{link}\n\nEr läuft in 1 Stunde ab. Öffnen Sie ihn in einem Browser, in dem Sie bei diesem Konto angemeldet sind; wenn Sie das Konto nicht erstellt haben, setzen Sie stattdessen sein Passwort zurück, dann gehört es nur Ihnen.',
    },
    es: {
      subject: 'Verifica tu correo',
      body: 'Hola, {email}:\n\nPara confirmar que esta dirección es tuya, abre este enlace:\n\n{link}\n\nCaduca en 1 hora. Ábrelo en un navegador donde hayas iniciado sesión en esta cuenta; si no creaste la cuenta, restablece su contraseña y será solo tuya.',
    },
    fr: {
      subject: 'Confirmez votre adresse e-mail',
      body: 'Bonjour {email},\n\nPour confirmer que cette adresse est la vôtre, ouvrez ce lien :\n\n{link}\n\nIl expire dans 1 heure. Ouvrez-le dans un navigateur où vous êtes connecté à ce compte ; si vous n’avez pas créé ce compte, réinitialisez plutôt son mot de passe, et il ne sera qu’à vous.',
    },
    hu: {
      subject: 'E-mail-cím megerősítése',
      body: 'Üdv, {email}!\n\nAnnak megerősítéséhez, hogy ez a cím a tiéd, nyisd meg ezt a hivatkozást:\n\n{link}\n\n1 óra múlva lejár. Olyan böngészőben nyisd meg, amelyben be vagy jelentkezve ebbe a fiókba; ha nem te hoztad létre a fiókot, inkább állítsd vissza a jelszavát, és csak a tiéd lesz.',
    },
    it: {
      subject: 'Conferma il tuo indirizzo e-mail',
      body: 'Ciao {email},\n\nPer confermare che questo indirizzo è tuo, apri questo link:\n\n{link}\n\nScade tra 1 ora. Aprilo in un browser in cui hai effettuato l’accesso a questo account; se non hai creato tu l’account, reimpostane invece la password e sarà solo tuo.',
    },
    nl: {
      subject: 'Bevestig je e-mailadres',
      body: 'Hallo {email},\n\nOpen deze link om te bevestigen dat dit adres van jou is:\n\n{link}\n\nDe link verloopt over 1 uur. Open hem in een browser waarin je bij dit account bent ingelogd; heb je het account niet zelf gemaakt, stel dan het wachtwoord opnieuw in en het is alleen van jou.',
    },
    pl: {
      subject: 'Potwierdź adres e-mail',
      body: 'Witaj, {email}!\n\nAby potwierdzić, że ten adres należy do Ciebie, otwórz ten link:\n\n{link}\n\nWygasa za 1 godzinę. Otwórz go w przeglądarce, w której jesteś zalogowany na to konto; jeśli to nie Ty je założyłeś, zresetuj zamiast tego hasło, a konto będzie tylko Twoje.',
    },
  },
  sign_in_link: {
    en: {
      subject: 'Your sign-in link',
      body: 'To sign in to {site}, open this link:\n\n{link}\n\nIt works once and expires in 5 minutes. If you did not ask for it, ignore this message.',
    },
    ro: {
      subject: 'Linkul tău de autentificare',
      body: 'Ca să intri în {site}, deschide acest link:\n\n{link}\n\nMerge o singură dată și expiră în 5 minute. Dacă nu tu l-ai cerut, ignoră acest mesaj.',
    },
    de: {
      subject: 'Ihr Anmeldelink',
      body: 'Um sich bei {site} anzumelden, öffnen Sie diesen Link:\n\n{link}\n\nEr gilt einmal und läuft in 5 Minuten ab. Wenn Sie ihn nicht angefordert haben, ignorieren Sie diese Nachricht.',
    },
    es: {
      subject: 'Tu enlace para iniciar sesión',
      body: 'Para entrar en {site}, abre este enlace:\n\n{link}\n\nSirve una vez y caduca en 5 minutos. Si no lo has pedido, ignora este mensaje.',
    },
    fr: {
      subject: 'Votre lien de connexion',
      body: 'Pour vous connecter à {site}, ouvrez ce lien :\n\n{link}\n\nIl fonctionne une seule fois et expire dans 5 minutes. Si vous ne l’avez pas demandé, ignorez ce message.',
    },
    hu: {
      subject: 'Bejelentkezési hivatkozás',
      body: 'A bejelentkezéshez itt: {site}, nyisd meg ezt a hivatkozást:\n\n{link}\n\nEgyszer használható, és 5 perc múlva lejár. Ha nem te kérted, hagyd figyelmen kívül ezt az üzenetet.',
    },
    it: {
      subject: 'Il tuo link di accesso',
      body: 'Per accedere a {site}, apri questo link:\n\n{link}\n\nVale una sola volta e scade tra 5 minuti. Se non l’hai richiesto tu, ignora questo messaggio.',
    },
    nl: {
      subject: 'Je aanmeldlink',
      body: 'Open deze link om je aan te melden bij {site}:\n\n{link}\n\nHij werkt één keer en verloopt over 5 minuten. Heb je dit niet gevraagd, negeer dit bericht dan.',
    },
    pl: {
      subject: 'Twój link do logowania',
      body: 'Aby zalogować się do {site}, otwórz ten link:\n\n{link}\n\nDziała jeden raz i wygasa za 5 minut. Jeśli to nie Twoja prośba, zignoruj tę wiadomość.',
    },
  },
  sign_in_code: {
    en: {
      subject: 'Your sign-in code',
      body: 'Your code to sign in to {site}:\n\n{code}\n\nIt works once and expires in 5 minutes. Do not give it to anyone. If you did not ask for it, ignore this message.',
    },
    ro: {
      subject: 'Codul tău de autentificare',
      body: 'Codul cu care intri în {site}:\n\n{code}\n\nMerge o singură dată și expiră în 5 minute. Nu îl da nimănui. Dacă nu tu l-ai cerut, ignoră acest mesaj.',
    },
    de: {
      subject: 'Ihr Anmeldecode',
      body: 'Ihr Code für die Anmeldung bei {site}:\n\n{code}\n\nEr gilt einmal und läuft in 5 Minuten ab. Geben Sie ihn niemandem. Wenn Sie ihn nicht angefordert haben, ignorieren Sie diese Nachricht.',
    },
    es: {
      subject: 'Tu código para iniciar sesión',
      body: 'Tu código para entrar en {site}:\n\n{code}\n\nSirve una vez y caduca en 5 minutos. No se lo des a nadie. Si no lo has pedido, ignora este mensaje.',
    },
    fr: {
      subject: 'Votre code de connexion',
      body: 'Votre code pour vous connecter à {site} :\n\n{code}\n\nIl fonctionne une seule fois et expire dans 5 minutes. Ne le donnez à personne. Si vous ne l’avez pas demandé, ignorez ce message.',
    },
    hu: {
      subject: 'Bejelentkezési kód',
      body: 'A kódod a bejelentkezéshez itt: {site}\n\n{code}\n\nEgyszer használható, és 5 perc múlva lejár. Ne add meg senkinek. Ha nem te kérted, hagyd figyelmen kívül ezt az üzenetet.',
    },
    it: {
      subject: 'Il tuo codice di accesso',
      body: 'Il tuo codice per accedere a {site}:\n\n{code}\n\nVale una sola volta e scade tra 5 minuti. Non darlo a nessuno. Se non l’hai richiesto tu, ignora questo messaggio.',
    },
    nl: {
      subject: 'Je aanmeldcode',
      body: 'Je code om je aan te melden bij {site}:\n\n{code}\n\nHij werkt één keer en verloopt over 5 minuten. Geef hem aan niemand. Heb je dit niet gevraagd, negeer dit bericht dan.',
    },
    pl: {
      subject: 'Twój kod logowania',
      body: 'Twój kod do logowania w {site}:\n\n{code}\n\nDziała jeden raz i wygasa za 5 minut. Nikomu go nie podawaj. Jeśli to nie Twoja prośba, zignoruj tę wiadomość.',
    },
  },
  invitation: {
    en: {
      subject: 'You have been invited to {site}',
      body: 'You have been invited to join {site}. To accept, open this link:\n\n{link}\n\nIt expires in 48 hours.',
    },
    ro: {
      subject: 'Ai fost invitat în {site}',
      body: 'Ai primit o invitație în {site}. Ca să o accepți, deschide acest link:\n\n{link}\n\nExpiră în 48 de ore.',
    },
    de: {
      subject: 'Einladung zu {site}',
      body: 'Sie wurden zu {site} eingeladen. Um die Einladung anzunehmen, öffnen Sie diesen Link:\n\n{link}\n\nEr läuft in 48 Stunden ab.',
    },
    es: {
      subject: 'Invitación a {site}',
      body: 'Has recibido una invitación a {site}. Para aceptarla, abre este enlace:\n\n{link}\n\nCaduca en 48 horas.',
    },
    fr: {
      subject: 'Invitation à rejoindre {site}',
      body: 'Vous avez reçu une invitation à rejoindre {site}. Pour l’accepter, ouvrez ce lien :\n\n{link}\n\nIl expire dans 48 heures.',
    },
    hu: {
      subject: 'Meghívó: {site}',
      body: 'Meghívót kaptál ide: {site}. Az elfogadáshoz nyisd meg ezt a hivatkozást:\n\n{link}\n\n48 óra múlva lejár.',
    },
    it: {
      subject: 'Invito a {site}',
      body: 'Hai ricevuto un invito a {site}. Per accettarlo, apri questo link:\n\n{link}\n\nScade tra 48 ore.',
    },
    nl: {
      subject: 'Uitnodiging voor {site}',
      body: 'Je bent uitgenodigd voor {site}. Open deze link om de uitnodiging te accepteren:\n\n{link}\n\nDe link verloopt over 48 uur.',
    },
    pl: {
      subject: 'Zaproszenie do {site}',
      body: 'Masz zaproszenie do {site}. Aby je przyjąć, otwórz ten link:\n\n{link}\n\nWygasa za 48 godzin.',
    },
  },
  factor_changed: {
    en: {
      subject: 'Your sign-in methods changed',
      body: 'Hi {email},\n\n{change}\n\nIf this was not you, sign in and review your security settings, or contact your administrator.',
    },
    ro: {
      subject: 'Metodele tale de autentificare s-au schimbat',
      body: 'Bună, {email},\n\n{change}\n\nDacă nu ai fost tu, intră în cont și verifică setările de securitate sau scrie administratorului.',
    },
    de: {
      subject: 'Ihre Anmeldemethoden wurden geändert',
      body: 'Hallo {email},\n\n{change}\n\nWenn Sie das nicht waren, melden Sie sich an und prüfen Sie Ihre Sicherheitseinstellungen, oder wenden Sie sich an Ihren Administrator.',
    },
    es: {
      subject: 'Tus métodos de inicio de sesión han cambiado',
      body: 'Hola, {email}:\n\n{change}\n\nSi no has sido tú, inicia sesión y revisa tu configuración de seguridad, o contacta con tu administrador.',
    },
    fr: {
      subject: 'Vos méthodes de connexion ont changé',
      body: 'Bonjour {email},\n\n{change}\n\nSi ce n’était pas vous, connectez-vous et vérifiez vos paramètres de sécurité, ou contactez votre administrateur.',
    },
    hu: {
      subject: 'Megváltoztak a bejelentkezési módjaid',
      body: 'Üdv, {email}!\n\n{change}\n\nHa nem te voltál, jelentkezz be és ellenőrizd a biztonsági beállításaidat, vagy fordulj a rendszergazdához.',
    },
    it: {
      subject: 'I tuoi metodi di accesso sono cambiati',
      body: 'Ciao {email},\n\n{change}\n\nSe non sei stato tu, accedi e controlla le impostazioni di sicurezza, oppure contatta l’amministratore.',
    },
    nl: {
      subject: 'Je aanmeldmethoden zijn gewijzigd',
      body: 'Hallo {email},\n\n{change}\n\nWas jij dit niet, meld je dan aan en controleer je beveiligingsinstellingen, of neem contact op met je beheerder.',
    },
    pl: {
      subject: 'Zmieniono Twoje metody logowania',
      body: 'Witaj, {email}!\n\n{change}\n\nJeśli to nie Ty, zaloguj się i sprawdź ustawienia zabezpieczeń lub skontaktuj się z administratorem.',
    },
  },
  account_blocked: {
    en: {
      subject: 'Your account was blocked',
      body: 'An administrator blocked your account on {site}.',
    },
    ro: {
      subject: 'Contul tău a fost blocat',
      body: 'Un administrator ți-a blocat contul din {site}.',
    },
    de: {
      subject: 'Ihr Konto wurde gesperrt',
      body: 'Ein Administrator hat Ihr Konto bei {site} gesperrt.',
    },
    es: {
      subject: 'Tu cuenta ha sido bloqueada',
      body: 'Un administrador ha bloqueado tu cuenta en {site}.',
    },
    fr: {
      subject: 'Votre compte a été bloqué',
      body: 'Un administrateur a bloqué votre compte sur {site}.',
    },
    hu: {
      subject: 'A fiókodat letiltották',
      body: 'Egy rendszergazda letiltotta a fiókodat itt: {site}.',
    },
    it: {
      subject: 'Il tuo account è stato bloccato',
      body: 'Un amministratore ha bloccato il tuo account su {site}.',
    },
    nl: {
      subject: 'Je account is geblokkeerd',
      body: 'Een beheerder heeft je account bij {site} geblokkeerd.',
    },
    pl: {
      subject: 'Twoje konto zostało zablokowane',
      body: 'Administrator zablokował Twoje konto w {site}.',
    },
  },
  account_blocked_until: {
    en: {
      subject: 'Your account was blocked',
      body: 'An administrator blocked your account on {site} until {until}.',
    },
    ro: {
      subject: 'Contul tău a fost blocat',
      body: 'Un administrator ți-a blocat contul din {site} până la {until}.',
    },
    de: {
      subject: 'Ihr Konto wurde gesperrt',
      body: 'Ein Administrator hat Ihr Konto bei {site} bis {until} gesperrt.',
    },
    es: {
      subject: 'Tu cuenta ha sido bloqueada',
      body: 'Un administrador ha bloqueado tu cuenta en {site} hasta el {until}.',
    },
    fr: {
      subject: 'Votre compte a été bloqué',
      body: 'Un administrateur a bloqué votre compte sur {site} jusqu’au {until}.',
    },
    hu: {
      subject: 'A fiókodat letiltották',
      body: 'Egy rendszergazda letiltotta a fiókodat itt: {site}. A letiltás vége: {until}.',
    },
    it: {
      subject: 'Il tuo account è stato bloccato',
      body: 'Un amministratore ha bloccato il tuo account su {site} fino al {until}.',
    },
    nl: {
      subject: 'Je account is geblokkeerd',
      body: 'Een beheerder heeft je account bij {site} geblokkeerd tot {until}.',
    },
    pl: {
      subject: 'Twoje konto zostało zablokowane',
      body: 'Administrator zablokował Twoje konto w {site} do {until}.',
    },
  },
  account_unblocked: {
    en: {
      subject: 'Your account was unblocked',
      body: 'An administrator unblocked your account on {site}. You can sign in again.',
    },
    ro: {
      subject: 'Contul tău a fost deblocat',
      body: 'Un administrator ți-a deblocat contul din {site}. Poți intra din nou.',
    },
    de: {
      subject: 'Ihr Konto wurde entsperrt',
      body: 'Ein Administrator hat Ihr Konto bei {site} entsperrt. Sie können sich wieder anmelden.',
    },
    es: {
      subject: 'Tu cuenta ha sido desbloqueada',
      body: 'Un administrador ha desbloqueado tu cuenta en {site}. Ya puedes iniciar sesión.',
    },
    fr: {
      subject: 'Votre compte a été débloqué',
      body: 'Un administrateur a débloqué votre compte sur {site}. Vous pouvez de nouveau vous connecter.',
    },
    hu: {
      subject: 'A fiókod letiltását feloldották',
      body: 'Egy rendszergazda feloldotta a fiókod letiltását itt: {site}. Újra bejelentkezhetsz.',
    },
    it: {
      subject: 'Il tuo account è stato sbloccato',
      body: 'Un amministratore ha sbloccato il tuo account su {site}. Puoi accedere di nuovo.',
    },
    nl: {
      subject: 'Je account is gedeblokkeerd',
      body: 'Een beheerder heeft je account bij {site} gedeblokkeerd. Je kunt je weer aanmelden.',
    },
    pl: {
      subject: 'Twoje konto zostało odblokowane',
      body: 'Administrator odblokował Twoje konto w {site}. Możesz się znowu zalogować.',
    },
  },
  new_browser: {
    en: {
      subject: 'A new sign-in to {site}',
      body: 'Hi {email},\n\nSomebody signed in to your account from a browser it had not been used from before.\n\nBrowser: {browser}\nAddress: {address}\nTime: {time}\n\nIf it was you, there is nothing to do. If not, use "Forgot password" on the sign-in page: a new password signs out every device.',
    },
    ro: {
      subject: 'O autentificare nouă în {site}',
      body: 'Bună, {email},\n\nCineva a intrat în contul tău dintr-un browser folosit pentru prima dată.\n\nBrowser: {browser}\nAdresă: {address}\nOra: {time}\n\nDacă ai fost tu, nu ai nimic de făcut. Dacă nu, folosește „Am uitat parola” din pagina de autentificare: o parolă nouă deconectează toate dispozitivele.',
    },
    de: {
      subject: 'Neue Anmeldung bei {site}',
      body: 'Hallo {email},\n\nJemand hat sich in Ihrem Konto mit einem Browser angemeldet, der dafür noch nie benutzt wurde.\n\nBrowser: {browser}\nAdresse: {address}\nZeit: {time}\n\nWenn Sie das waren, müssen Sie nichts tun. Wenn nicht, nutzen Sie „Passwort vergessen“ auf der Anmeldeseite: Ein neues Passwort meldet alle Geräte ab.',
    },
    es: {
      subject: 'Nuevo inicio de sesión en {site}',
      body: 'Hola, {email}:\n\nAlguien ha entrado en tu cuenta desde un navegador que no se había usado antes.\n\nNavegador: {browser}\nDirección: {address}\nHora: {time}\n\nSi has sido tú, no tienes que hacer nada. Si no, usa «He olvidado mi contraseña» en la página de inicio de sesión: una contraseña nueva cierra la sesión en todos los dispositivos.',
    },
    fr: {
      subject: 'Nouvelle connexion à {site}',
      body: 'Bonjour {email},\n\nQuelqu’un s’est connecté à votre compte depuis un navigateur jamais utilisé auparavant.\n\nNavigateur : {browser}\nAdresse : {address}\nHeure : {time}\n\nSi c’était vous, il n’y a rien à faire. Sinon, utilisez « Mot de passe oublié » sur la page de connexion : un nouveau mot de passe déconnecte tous les appareils.',
    },
    hu: {
      subject: 'Új bejelentkezés: {site}',
      body: 'Üdv, {email}!\n\nValaki egy eddig nem használt böngészőből jelentkezett be a fiókodba.\n\nBöngésző: {browser}\nCím: {address}\nIdőpont: {time}\n\nHa te voltál, nincs teendőd. Ha nem, használd az „Elfelejtett jelszó” lehetőséget a bejelentkezési oldalon: az új jelszó minden eszközt kijelentkeztet.',
    },
    it: {
      subject: 'Nuovo accesso a {site}',
      body: 'Ciao {email},\n\nQualcuno è entrato nel tuo account da un browser mai usato prima.\n\nBrowser: {browser}\nIndirizzo: {address}\nOra: {time}\n\nSe sei stato tu, non devi fare nulla. Altrimenti usa «Password dimenticata» nella pagina di accesso: una nuova password disconnette tutti i dispositivi.',
    },
    nl: {
      subject: 'Nieuwe aanmelding bij {site}',
      body: 'Hallo {email},\n\nIemand heeft zich bij je account aangemeld vanuit een browser die nog niet eerder was gebruikt.\n\nBrowser: {browser}\nAdres: {address}\nTijd: {time}\n\nWas jij dit, dan hoef je niets te doen. Zo niet, gebruik dan ‘Wachtwoord vergeten’ op de aanmeldpagina: een nieuw wachtwoord meldt alle apparaten af.',
    },
    pl: {
      subject: 'Nowe logowanie do {site}',
      body: 'Witaj, {email}!\n\nKtoś zalogował się na Twoje konto z przeglądarki, której wcześniej nie używano.\n\nPrzeglądarka: {browser}\nAdres: {address}\nCzas: {time}\n\nJeśli to Ty, nic nie musisz robić. Jeśli nie, użyj opcji „Nie pamiętam hasła” na stronie logowania: nowe hasło wyloguje wszystkie urządzenia.',
    },
  },
} as const satisfies Record<string, Record<MailLanguage, MailText>>;

export type AccountMail = keyof typeof ACCOUNT_MAIL_TEXTS;

/** What `{change}` says in `factor_changed`. */
export const FACTOR_CHANGES = {
  passkey_added: {
    en: 'A passkey was added to your account.',
    ro: 'O cheie de acces (passkey) a fost adăugată la contul tău.',
    de: 'Ihrem Konto wurde ein Passkey hinzugefügt.',
    es: 'Se ha añadido una llave de acceso a tu cuenta.',
    fr: 'Une clé d’accès a été ajoutée à votre compte.',
    hu: 'Egy azonosítókulcsot adtak a fiókodhoz.',
    it: 'Una passkey è stata aggiunta al tuo account.',
    nl: 'Er is een passkey aan je account toegevoegd.',
    pl: 'Do Twojego konta dodano klucz dostępu.',
  },
  passkey_removed: {
    en: 'A passkey was removed from your account.',
    ro: 'O cheie de acces (passkey) a fost ștearsă din contul tău.',
    de: 'Ein Passkey wurde aus Ihrem Konto entfernt.',
    es: 'Se ha eliminado una llave de acceso de tu cuenta.',
    fr: 'Une clé d’accès a été supprimée de votre compte.',
    hu: 'Egy azonosítókulcsot eltávolítottak a fiókodból.',
    it: 'Una passkey è stata rimossa dal tuo account.',
    nl: 'Er is een passkey uit je account verwijderd.',
    pl: 'Z Twojego konta usunięto klucz dostępu.',
  },
  totp_added: {
    en: 'An authenticator app was enabled on your account.',
    ro: 'O aplicație de autentificare a fost activată pe contul tău.',
    de: 'Für Ihr Konto wurde eine Authentifizierungs-App aktiviert.',
    es: 'Se ha activado una aplicación de autenticación en tu cuenta.',
    fr: 'Une application d’authentification a été activée sur votre compte.',
    hu: 'Hitelesítő alkalmazást kapcsoltak be a fiókodon.',
    it: 'Un’app di autenticazione è stata attivata sul tuo account.',
    nl: 'Er is een authenticator-app ingeschakeld voor je account.',
    pl: 'Na Twoim koncie włączono aplikację uwierzytelniającą.',
  },
  totp_removed: {
    en: 'The authenticator app was disabled on your account.',
    ro: 'Aplicația de autentificare a fost dezactivată pe contul tău.',
    de: 'Die Authentifizierungs-App wurde für Ihr Konto deaktiviert.',
    es: 'Se ha desactivado la aplicación de autenticación en tu cuenta.',
    fr: 'L’application d’authentification a été désactivée sur votre compte.',
    hu: 'Kikapcsolták a hitelesítő alkalmazást a fiókodon.',
    it: 'L’app di autenticazione è stata disattivata sul tuo account.',
    nl: 'De authenticator-app is uitgeschakeld voor je account.',
    pl: 'Na Twoim koncie wyłączono aplikację uwierzytelniającą.',
  },
  factors_reset: {
    en: 'An administrator reset the passkeys and authenticator app on your account. Add one again in your security settings.',
    ro: 'Un administrator a resetat cheile de acces și aplicația de autentificare de pe contul tău. Adaugă din nou una din setările de securitate.',
    de: 'Ein Administrator hat die Passkeys und die Authentifizierungs-App Ihres Kontos zurückgesetzt. Fügen Sie in den Sicherheitseinstellungen wieder eine Methode hinzu.',
    es: 'Un administrador ha restablecido las llaves de acceso y la aplicación de autenticación de tu cuenta. Añade una de nuevo en tu configuración de seguridad.',
    fr: 'Un administrateur a réinitialisé les clés d’accès et l’application d’authentification de votre compte. Ajoutez-en une à nouveau dans vos paramètres de sécurité.',
    hu: 'Egy rendszergazda visszaállította a fiókod azonosítókulcsait és hitelesítő alkalmazását. Adj hozzá újra egyet a biztonsági beállításokban.',
    it: 'Un amministratore ha reimpostato le passkey e l’app di autenticazione del tuo account. Aggiungine di nuovo una nelle impostazioni di sicurezza.',
    nl: 'Een beheerder heeft de passkeys en de authenticator-app van je account gereset. Voeg er opnieuw een toe in je beveiligingsinstellingen.',
    pl: 'Administrator zresetował klucze dostępu i aplikację uwierzytelniającą na Twoim koncie. Dodaj metodę ponownie w ustawieniach zabezpieczeń.',
  },
} as const satisfies Record<string, Record<MailLanguage, string>>;

export type MailedFactorChange = keyof typeof FACTOR_CHANGES;

/**
 * The page a verification link opens when nobody is signed in to its account
 * (lib/address-proof.ts). Not a mail, so not an administrator's to reword.
 */
export const VERIFY_LINK_PAGE: Record<MailLanguage, MailText> = {
  en: {
    subject: 'Your address is not confirmed yet',
    body: 'If you created an account at {site} with this address, sign in to it in this browser, then open the link in the mail again.\n\nIf you did not create it, somebody else used your address. Do not confirm it: go to {site}, choose “Forgot your password?” and set a new one. The account is then yours alone, and whoever made it is out.\n\n{link}',
  },
  ro: {
    subject: 'Adresa ta nu este încă confirmată',
    body: 'Dacă ți-ai creat un cont la {site} cu această adresă, autentifică-te în el în acest browser, apoi deschide din nou linkul din e-mail.\n\nDacă nu tu l-ai creat, altcineva ți-a folosit adresa. Nu o confirma: mergi la {site}, alege „Ai uitat parola?” și setează una nouă. Contul rămâne atunci doar al tău, iar cel care l-a creat nu mai are acces.\n\n{link}',
  },
  de: {
    subject: 'Ihre Adresse ist noch nicht bestätigt',
    body: 'Wenn Sie mit dieser Adresse ein Konto bei {site} erstellt haben, melden Sie sich in diesem Browser dort an und öffnen Sie den Link aus der E-Mail erneut.\n\nWenn Sie es nicht erstellt haben, hat jemand anderes Ihre Adresse verwendet. Bestätigen Sie sie nicht: Gehen Sie zu {site}, wählen Sie „Passwort vergessen?“ und legen Sie ein neues fest. Das Konto gehört dann nur Ihnen, und wer es erstellt hat, hat keinen Zugang mehr.\n\n{link}',
  },
  es: {
    subject: 'Tu dirección aún no está confirmada',
    body: 'Si creaste una cuenta en {site} con esta dirección, inicia sesión en ella en este navegador y vuelve a abrir el enlace del correo.\n\nSi no la creaste, otra persona usó tu dirección. No la confirmes: ve a {site}, elige «¿Olvidaste tu contraseña?» y pon una nueva. La cuenta será entonces solo tuya, y quien la creó se queda fuera.\n\n{link}',
  },
  fr: {
    subject: 'Votre adresse n’est pas encore confirmée',
    body: 'Si vous avez créé un compte sur {site} avec cette adresse, connectez-vous à ce compte dans ce navigateur, puis ouvrez de nouveau le lien reçu par e-mail.\n\nSi vous ne l’avez pas créé, quelqu’un d’autre a utilisé votre adresse. Ne la confirmez pas : allez sur {site}, choisissez « Mot de passe oublié ? » et définissez-en un nouveau. Le compte n’est alors plus qu’à vous, et la personne qui l’a créé n’y a plus accès.\n\n{link}',
  },
  hu: {
    subject: 'A címed még nincs megerősítve',
    body: 'Ha te hoztál létre fiókot ezzel a címmel itt: {site}, jelentkezz be ebben a böngészőben, majd nyisd meg újra a levélben kapott hivatkozást.\n\nHa nem te hoztad létre, valaki más használta a címedet. Ne erősítsd meg: menj ide: {site}, válaszd az „Elfelejtetted a jelszavad?” lehetőséget, és adj meg újat. A fiók ekkor csak a tiéd lesz, és aki létrehozta, nem fér hozzá többé.\n\n{link}',
  },
  it: {
    subject: 'Il tuo indirizzo non è ancora confermato',
    body: 'Se hai creato un account su {site} con questo indirizzo, accedi a quell’account in questo browser e apri di nuovo il link ricevuto per e-mail.\n\nSe non l’hai creato tu, qualcun altro ha usato il tuo indirizzo. Non confermarlo: vai su {site}, scegli «Password dimenticata?» e impostane una nuova. L’account sarà allora solo tuo e chi l’ha creato ne resterà fuori.\n\n{link}',
  },
  nl: {
    subject: 'Je adres is nog niet bevestigd',
    body: 'Heb je met dit adres een account bij {site} gemaakt, log daar dan in deze browser op in en open de link uit de e-mail opnieuw.\n\nHeb je het niet gemaakt, dan heeft iemand anders je adres gebruikt. Bevestig het niet: ga naar {site}, kies ‘Wachtwoord vergeten?’ en stel een nieuw in. Het account is dan alleen van jou en wie het maakte heeft geen toegang meer.\n\n{link}',
  },
  pl: {
    subject: 'Twój adres nie jest jeszcze potwierdzony',
    body: 'Jeśli konto w {site} z tym adresem to Twoje konto, zaloguj się na nie w tej przeglądarce, a potem ponownie otwórz link z wiadomości.\n\nJeśli to nie Ty je założyłeś, ktoś inny użył Twojego adresu. Nie potwierdzaj go: wejdź na {site}, wybierz „Nie pamiętasz hasła?” i ustaw nowe. Konto będzie wtedy tylko Twoje, a osoba, która je założyła, straci dostęp.\n\n{link}',
  },
};
