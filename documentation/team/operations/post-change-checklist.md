## 2026-12-31 – MAIL_PISMO-2 – powiązania pism z mailami, wiele do wielu

- Kolejność: kopia bazy, migracja 017 z letters (tabela Letters_Mails i przeniesienie powiązań), serwer, zaraz potem strona. Poza godzinami pracy: do startu nowego serwera stary zapisuje powiązania tylko w starych polach. Bez nowych zmiennych i zależności. Między migracją a wydaniem serwera nie zmieniać ustawień Heroku.
- Kontrola par, a nie samych liczb. Oba zapytania mają dać 0, po migracji i zaraz po starcie nowego serwera (do naprawy pismo powiązane w tym oknie z poufnym mailem jest jawne):
  - `SELECT COUNT(*) FROM Letters l WHERE NOT (l.IncomingMailId <=> (SELECT k.IncomingMailId FROM Letters_Mails k WHERE k.LetterId=l.Id AND k.Role='CARRIES' ORDER BY k.Id LIMIT 1));`
  - `SELECT COUNT(*) FROM IncomingMails m WHERE NOT (m.RegardingLetterId <=> (SELECT k.LetterId FROM Letters_Mails k WHERE k.IncomingMailId=m.Id AND k.Role='ABOUT' ORDER BY k.Id LIMIT 1));`
- Po wydaniu serwera najpierw kontrola par, dopiero potem ewentualna naprawa. Rozbieżność to zapis starego serwera z okna wydania i obowiązuje stare pole: powiązanie dopisane powtarza INSERT IGNORE z 017, a odpięte albo zamienione trzeba usunąć z Letters_Mails. Zanim ktoś zacznie wiązać maile w nowej wersji, bo wtedy obowiązuje już tabela.
- Kolumn Letters.IncomingMailId i IncomingMails.RegardingLetterId nie ustawiać ręcznie. Są lustrem dla starej wersji i skilla rejestracji pism, zapisuje je tylko letterMails.ts. Po trwałym skasowaniu maila lustro bywa puste mimo kolejnego maila z pismem. Usunąć je razem z funkcją mirror osobnym wydaniem, gdy wydanie się przyjmie i skill przestanie je czytać.
- PUT /letter/:id z innym incomingMailId niż zapisany zwraca 409 (dotąd po cichu podmieniał mail). Mail zmienia się w widoku wiadomości.
- Po wydaniu: pismo z odpowiedzią na maila pokazuje całą rozmowę z powodem przy każdym mailu, przekazanie maila z pismem dostaje „dotyczy pisma”, odpięcie działa. Współpracownik nie widzi numerów pism spoza swoich projektów.
- Wycofanie strony: w każdej chwili. Wycofanie serwera: najpierw przeliczyć oba stare pola dwoma UPDATE z 017_letters_mails_down (bez DROP). Stary serwer zna jeden mail przy piśmie, więc gdy `SELECT LetterId FROM Letters_Mails WHERE Role='CARRIES' GROUP BY LetterId HAVING COUNT(*)>1` coś zwraca, cofnąć tylko stronę albo świadomie zostawić drugie powiązania w tabeli, niewidoczne do ponownego wydania. Tabeli nie usuwać. Serwera NIE cofać, gdy poniższe zapytanie coś zwraca: stary serwer patrzy tylko na pierwszy mail i pokazałby poufne pismo osobom bez uprawnień. Stary serwer nie zna wpisu 017 w rejestrze migracji, więc jego weryfikacja (migrate.js verify) go odrzuci: przed cofnięciem uzgodnić rejestr.
  - `SELECT k.LetterId FROM Letters_Mails k JOIN IncomingMails m ON m.Id=k.IncomingMailId LEFT JOIN MailThreadPrivacy p ON p.ThreadKey=COALESCE(m.ThreadKey,m.MessageId) AND p.Confidential=1 WHERE k.Role='CARRIES' GROUP BY k.LetterId HAVING COUNT(p.ThreadKey)>0 AND SUBSTRING_INDEX(GROUP_CONCAT(p.ThreadKey IS NOT NULL ORDER BY k.Id),',',1)='0';`

## 2026-12-31 – MAIL_PISMO-1, poprawki po odbiorze

- Kolejność: po wspólnym wydaniu poczty i notatek; serwer, potem strona. Bez migracji, zmiennych i zależności. Obie części działają też osobno.
- Po wydaniu: plik „Zał. 1 próba.pdf” wgrany do pisma próbnego ma na Dysku tę samą nazwę; po „Eksportuj do PDF” nowy plik sam pojawia się w panelu pisma. Nazwy plików wgranych wcześniej się nie zmieniają.
- Wycofanie: poprzednia wersja strony i serwera, w dowolnej kolejności.

## 2026-12-31 – Wspólne wydanie: notatki inspektorów, poczta i pisma dla FIDmana

- Jedna kolejność zamiast trzech opisanych niżej: FIDman bez nowych kluczy, kopia bazy PS, migracje 015 i 016 z letters oraz 004 z topics, serwer PS, strona PS, na końcu klucze, każdy po osobnej zgodzie.
- Między migracjami a wydaniem serwera nie zmieniać ustawień Heroku: stary kod odrzuca nieznane mu wpisy rejestru migracji.
- Po wydaniu serwera powtórzyć końcowy UPDATE z 015, bo stary kod mógł w tym czasie zapisać próby wysyłki bez ThreadKey.

## 2026-12-31 – Notatki inspektorów z FIDmana

- Najpierw FIDman, potem PS: starszy FIDman odrzuca listę osób z nowym polem inspectors.
- Przed wydaniem serwera po kopii bazy zastosować migrację 004 z topics (kolumna FromInspector w WorkNotes; ponowne uruchomienie niczego nie zmienia).
- Na obu serwerach ustawić nowy FIDMAN_NOTES_TOKEN (32–512 znaków ASCII bez spacji), inny niż klucze pism, poczty i EAG. Bez klucza notatki z telefonu nie wchodzą, reszta działa. Nie logować treści żądań.
- Po wydaniu dosłać listy osób umów skryptem fidmanPersonnelBackfill, bo umowy bez późniejszej zmiany ról nie dostaną listy inspektorów.
- Wycofanie: usunąć klucz. Kolumna może zostać.

## 2026-12-31 – MAIL_PISMO-1 – pismo w temacie: pliki, komentarze, podpis i wysyłka

- Kolejność: serwer, zaraz po nim strona. Bez migracji, nowych zmiennych i zależności.
- Między wydaniami stara strona przy wysyłce formalnej pisma bez podpisu w PS dostaje 409 z wyjaśnieniem, bo nie ma jeszcze pola potwierdzenia. Pisma podpisane w PS i maile robocze wychodzą normalnie. To samo dotyczy karty otwartej przed wydaniem, dopóki ktoś jej nie odświeży.
- Po wydaniu, na piśmie próbnym: podgląd plików pisma wychodzącego i przychodzącego, otwarte komentarze Dokumentu Google, szkic założony przed podpisem dostaje podpisany PDF, wysyłka bez podpisu prosi o potwierdzenie i zapisuje, kto potwierdził. Współpracownik ENVI widzi pliki, a komentarzy nie.
- Wycofanie w odwrotnej kolejności: strona, potem serwer. Baza bez zmian.

## 2026-12-30 – Poczta projektu w FIDmanie

- Na lokalnej kopii sprawdzono 016_fidman_mail w górę, w dół i ponownie w górę oraz rejestr migracji. Przed wydaniem po kopii bazy zastosować migrację 016 z letters. Sprawdzić cztery tabele i kaskadę usuwania plików. Ograniczyć dostęp do bajtów załączników także dla kont SQL.
- Wydać serwer i stronę PS przed włączeniem poczty po stronie FIDmana. Ustawić na obu serwerach nowy niezależny FIDMAN_MAIL_TOKEN (32–512 znaków ASCII bez spacji), a w FIDmanie PS_MAIL_URL. Nie logować żądań, odpowiedzi ani klucza. Sprawdzić limity pośredników dla 25 MiB pliku w JSON, blokadę poufnych i ponowne nadanie tego samego pliku.
- Zakres wysyłki i dozwolone adresy nadal wynikają z MAIL_DISPATCH_MAILBOX_IDS i MAIL_DISPATCH_RECIPIENT_ALLOWLIST. Dopiero po odbiorze zakładki i osobnej zgodzie ustawić FIDMAN_MAIL_WEB_URL (origin HTTPS) oraz FIDMAN_MAIL_NOTIFICATIONS=true w PS. Sprawdzić link do #/contract/{id}/poczta, automatyczną synchronizację i pierwszą partię powiadomień (nieprzeczytane z 30 dni).
- Wycofanie zaczyna się od wyłączenia powiadomień i usunięcia klucza poczty. Przed powrotem do starego kodu rozliczyć szkice UPLOAD i kopie oczekujące na zapis. Tabele zachować. Skrypt 016_fidman_mail_down usuwa pliki, przypisania i historię odczytów, wymaga kopii oraz uzgodnienia rejestru migracji.

## 2026-12-30 – Pisma z PS w FIDmanie

- Bez migracji. Po zgodzie na wydanie ustawić wyłącznie na obu serwerach niezależny losowy `FIDMAN_LETTERS_TOKEN` (32–512 drukowalnych znaków ASCII bez spacji). Brak, błędny format lub powtórzenie któregokolwiek klucza EAG zamyka odczyt pism.
- Kolejno wydać serwer PS, stronę PS i FIDmana. Sprawdzić odmowę bez klucza, listę powiązanej umowy i otwarcie pisma po zalogowaniu. Nie logować klucza ani danych pism.
- Wycofanie w odwrotnej kolejności. Usunięcie klucza po stronie PS wyłącza odczyt.

## 2026-12-29 – WIZYTY – wizyty na budowie przeniesione do FIDmana

- Kolejność: najpierw działający i odebrany moduł wizyt w FIDmanie (https://nowy.fidman.eu/#/wizyty), potem serwer PS, na końcu strona PS. Nowa strona ze starym serwerem nie zapisze uprawnień pracownika, bo stary serwer wymaga pola `canLogSiteVisits`.
- Między wydaniem serwera a strony stara ikona wizyt pokazuje „Nie udało się pobrać listy kontraktów”, a klient „Nie udało się pobrać podsumowania”. To samo widać w karcie otwartej przed wydaniem, dopóki ktoś jej nie odświeży. Stronę wydać zaraz po serwerze.
- Bez migracji, nowych zmiennych i zależności. Tabele `SiteVisits` i `SiteVisitPhotos`, kolumna `StaffMembers.CanLogSiteVisits`, plik `src/siteVisits/migrations/001_create_site_visits.sql` i zdjęcia testowe na Dysku zostają. Pliku migracji nie zmieniać ani nie usuwać (suma kontrolna w rejestrze).
- Po wydaniu serwera: `GET /site-visits/access` zwraca 410 z adresem FIDmana, zapis uprawnień pracownika ze starej strony przechodzi, kilometrówka działa. Po wydaniu strony: stara ikona i adres `/#/visits` pokazują stronę z przyciskiem do FIDmana (strona może dojść z opóźnieniem do ok. 10 minut), w menu nie ma wizyt. Odświeżyć mapy dostępów SB, bo ubyło 8 tras.
- Wycofanie w odwrotnej kolejności: najpierw strona, potem serwer. Baza bez zmian, flagi i wpisy testowe są na miejscu.

## 2026-12-27 – KONTRAKT – notatki robocze, wybór modelu AI, pisma i maile w sprawach

- Przed wydaniem serwera, po kopii bazy, zastosować `src/ai/migrations/001_ai_models.sql` (AiTaskSettings, AiUsage), `src/topics/migrations/002_work_notes.sql` (WorkNotes, WorkNotePhotos) i `003_topic_mails.sql` (Topics_Mails: mail przypisany do sprawy z tablicy). Bez nowych zależności. Serwer wydać przed stroną.
- Klucze: `OPENAI_API_KEY` (głos na tekst, opcjonalnie porządkowanie) i `POMOC_ANTHROPIC_API_KEY` (porządkowanie). Obecność sprawdzić bez wyświetlania wartości. Bez klucza notatki działają, znika mikrofon albo porządkowanie. Wspólny limit 10 USD miesięcznie jest w `src/ai/aiTasks.ts`.
- Informacja o przetwarzaniu danych ma nową wersję, więc każdy potwierdzi ją przy następnym wejściu do PS. Uprzedzić zespół.
- Notatki mogą zawierać dane wrażliwe. Wspólne konto bazy PS dla agentów (hasło `baza-ps`) czyta wszystkie tabele. Do 2026-12-27 mają je tylko pracownicy i kierownicy ENVI. Przed nadaniem go komuś z inną rolą odebrać temu kontu WorkNotes i WorkNotePhotos.
- Po wydaniu: zapisać, podyktować i usunąć notatkę próbną, zmienić model na ekranie Biuro → Modele AI, sprawdzić odmowę dla współpracownika. W „Sprawach projektów” otworzyć „Pisma i maile” największej umowy (pierwszy widok poniżej 2 s), przypisać mail do sprawy i go odpiąć. Przy wycofaniu cofnąć kod, tabele zostawić.

## 2026-12-27 – instalator Second Brain 0.32.25

- Instalator ENVI-SB-instalator.cmd, SHA256 dd797da94fc5ec12ccd8f81aba4c47c9ef517e019a1a53113fdc034c7dd581e1, i wymagana wersja rdzenia 0.32.25 na liście dostępów SB. Alarm o braku aktualizacji pojawi się 24 h po publikacji rdzenia, czyli od 28.12.2026 16:47.
- Bez zmian schematu, zmiennych, zależności i klienta. Po wdrożeniu sprawdź wersję przez GET /sbInstaller/info i aktywną rewizję Heroku. Poprzednia rewizja 8254be96.

## 2026-12-22 – EAG_PS-1 – dostęp do EAG

- Przed aktywacją sprawdzić kopię bazy i rejestr migracji. Przećwiczyć na kopii lokalnej migrację `src/sbAccess/migrations/009_eag_access.sql`. Po odrębnej zgodzie na bazę wykonać ją przez runner i sprawdzić klucz złożony tabeli EagAccessEvents, powiązania oraz zapis w rejestrze.
- Wygenerować niezależne, losowe wartości `EAG_FIDMAN_TOKEN` i `EAG_FIN_TOKEN` (32–512 drukowalnych znaków ASCII bez spacji). Przekazać je wyłącznie na serwer PS i odpowiedni serwer aplikacji. Nie umieszczać w kliencie, historii poleceń ani w logach. Zmiana przez WYDA po zatwierdzeniu SHA. Najpierw serwer PS, potem klient PS i aplikacje.
- Potwierdzić odmowę dla agenta, użytkownika bez zarządzania SB oraz konta bez znacznika aplikacji. Sprawdzić nadanie, wyłączenie, przywrócenie reguły i konflikt wersji na koncie testowym. W razie błędu zatrzymać korzystanie z EAG w aplikacjach, wycofać klienta i serwer przez WYDA. Zachować rejestr zmian i nie przywracać dostępu przez pominięcie kontroli.

## 2026-12-23 – INICJACJA-5 – Start umowy w rozmowie z agentem

- Bez migracji PS, nowych zależności i klienta PS. Lokalnie yarn typecheck i yarn test src/sbAccess src/setup/Sessions.
- Najpierw wydanie FIDmana z trasami /api/ps-sync/start/:id (z jego migracją), potem PS przez WYDA z FIDMAN_PROCEDURE=0. FIDMAN_SYNC_BASE_URL musi wskazywać https://nowy.fidman.eu; obecność FIDMAN_SYNC_TOKEN sprawdzić bez wyświetlania wartości.
- Trasy po stronie FIDmana działają tylko przy jego FIDMAN_WORKSPACE_READ=1. Po odrębnej zgodzie ustawić w PS FIDMAN_PROCEDURE=1 i odświeżyć mapy SB. Sprawdzić odczyt Startu i dokumentu na umowie testowej, odmowę osobie bez konta, roli lub prawa do umowy, brak trasy zapisu dla klucza ro oraz jedną uzgodnioną propozycję, która nie zmienia procedury.
- Po 503 przy zapisie najpierw odczytać Start umowy; nie ponawiać w ciemno. Wycofanie: FIDMAN_PROCEDURE=0 i odświeżenie map. Zapisane propozycje zostają w FIDmanie. FIDMAN_WORKSPACE_READ, pilot i Nysa mają oddzielne przełączniki.

## 2026-12-21 – ODBIORY – odczyt kontraktów i przetargów

- Bez migracji PS, zmiany zależności i klienta PS. Lokalnie yarn typecheck i yarn test fidmanWorkspace fidmanPilot agentRouteTable agentAccessMap --runInBand.
- Najpierw wydanie zgodnego API FIDmana, potem PS przez WYDA. Na Heroku pozostawić FIDMAN_WORKSPACE_READ=0 do odrębnej zgody na aktywację. Zweryfikować adres FIDMAN_SYNC_BASE_URL i obecność FIDMAN_SYNC_TOKEN bez wyświetlania jego wartości.
- Po zgodzie ustawić FIDMAN_WORKSPACE_READ=1, odświeżyć mapy SB, sprawdzić dozwolony kontrakt i przetarg oraz odmowę osobie bez aktywnego konta lub roli. Wyłączenie przez 0 i odświeżenie map. Pilot i Nysa mają oddzielne przełączniki.

## 2026-12-27 – wybór skrzynek pobieranych automatycznie na ekranie „Pisma”

- Migracja `src/mailboxes/migrations/005_auto_sync.sql` (kolumna `Mailboxes.AutoSync`, włączona tylko dla zbs.ik.01@) przed wydaniem serwera, po kopii bazy. Serwer wydać przed stroną.
- `MAIL_SYNC_MAILBOX_IDS` przestaje działać: harmonogram i ekran czytają `Mailboxes.AutoSync`. Zmienną usunąć z Heroku po sprawdzeniu pierwszego przebiegu. Komenda i częstotliwość w Heroku Scheduler bez zmian.
- Przy wycofaniu najpierw ustawić `MAIL_SYNC_MAILBOX_IDS` według kolumny, potem cofnąć kod; kolumnę zostawić.

## KORESPONDENCJA-8 — podgląd skrzynek pobieranych harmonogramem

- Bez migracji i zależności. `MAIL_SYNC_MAILBOX_IDS` (CSV Id) wskazuje skrzynki dla `node build/scripts/mail-sync.js`; pusta lista oznacza teraz **żadną**, wcześniej wszystkie. Na produkcji ustawione `6`, zadanie Heroku Scheduler co 10 minut (Eco) od 2026-12-22. `POST /correspondence/status` zwraca `autoSync`. Serwer wydać przed stroną.

## KORESPONDENCJA-7 — ulubione projekty

- Migracja `persons/projectAssignments/migrations/004` przed wydaniem serwera; zastosowana na produkcji 2026-12-22. Bez nowych zmiennych i zależności. Serwer wydać przed stroną (nowe trasy `/v2/favorite-projects`). Przy wycofaniu cofnąć kod, tabelę zostawić.

## KORESPONDENCJA — wydanie 2026-12-22

- Migracje 008–011 zastosowane i sprawdzone na produkcji envi-konsulting.kylos.pl/envikons_myEnvi, kod 6fb4705. Dowód, kopia i wycofanie: `db-migration-memory/production-kylos.md`. Wpisy KORESPONDENCJA-3 i -4 poniżej opisują przygotowanie.

## KORESPONDENCJA-4 — poprawki 1 (010)

- Po 009 zatrzymać procesy PS, zapisy i synchronizację. Sprawdzić docelową bazę, rejestr migracji, brak kolumny OriginalMessageId oraz pełną kopię z rejestrem. Dyspozytor sprawdza listę oczekujących migracji i uruchamia `yarn migrate:apply` najpierw na kopii lokalnej z ustawieniami jak dla 009. Produkcja osobno po zgodzie. Bez nowych zmiennych i zależności.
- Przed startem potwierdzić wpis 010 i zgodność IncomingMails z `src/letters/migrations/010_mail_original_message_id.sql` (nullable, utf8mb4_bin). Bez kolumny odczyt korespondencji zawiedzie. Przy niepełnym DDL odtworzyć pełną kopię z rejestrem.
- Sprawdzić ponowny zapis koperty i treści pod kluczem kolizji, brak propozycji, odmowę ukrycia i odpowiedź 409. Dawne kolizje bez oryginału pozostają chronione do ponownego odczytu. Po 30 dniach sprzątanie omija wszystkie zlecenia po próbie. Monitorować rozmiar MailDispatchRaw i MailDispatches.
- Przy wycofaniu zatrzymać procesy, zabezpieczyć nowe identyfikatory i przywrócić poprzedni kod wraz z kopią bazy i rejestrem. Referencyjny `010_mail_original_message_id_down.sql` usuwa oryginalne identyfikatory kolizji.

## KORESPONDENCJA-4

- Zatrzymać zapisy, wysyłkę i synchronizację. Sprawdzić docelowy serwer, bazę, rejestr migracji oraz SHOW CREATE TABLE dla MailDispatches, MailDispatchAttempts i IncomingMails. Wymagana kompletna 008, brak obiektów 009. Wykonać i sprawdzić pełną kopię z rejestrem.
- Dyspozytor uruchamia najpierw na odizolowanej kopii lokalnej (NODE_ENV=development, DB_NAME=envikons_local, YARN_IGNORE_ENGINES=true) yarn migrate:apply przed startem nowego kodu. Sprawdzić listę oczekujących migracji przed wykonaniem. Produkcja osobno po zgodzie i kopii. Bez nowych zmiennych i zależności.
- Porównać obie tabele z src/letters/migrations/009_mail_drafts.sql, w tym NEW, pola kosza, klucze, indeks i zachowane UNIQUE na LetterId. Potwierdzić wpis 009 w rejestrze, liczby wierszy i brak zmiany dawnych powiązań. Bez 009 nowe zapytania zgłoszą brak kolumn.
- Na kopii z atrapami transportu sprawdzić własne i wspólne szkice, brak dostępu do pisma, EXPLAIN liczników i TRASH, wersję pliku oraz zapis sprawy i powiązania przy kopii. W dwóch sesjach sprawdzić wyścigi edycji, usuwania, przejęcia i przywracania. Po usunięciu formalnego szkicu sprawdzić nową wysyłkę, konflikt przywrócenia oraz możliwość usunięcia pisma. Sprawdzić granicę 30 dni i zachowanie historii po sprzątaniu.
- Przerwany DDL może pozostawić część zmian bez wpisu w rejestrze. Wstrzymać start i odtworzyć pełną kopię z rejestrem. Przy wycofaniu zatrzymać procesy, zabezpieczyć nowe dane i cofnąć kod razem ze schematem. Stary kod widziałby kosz jako szkice. 009_mail_drafts_down.sql jest referencją, usuwa dane K4 i wymaga wcześniejszego rozstrzygnięcia NEW oraz kosza.

## KORESPONDENCJA-3

- 2026-12-21, lokalnie `localhost/envikons_local` (NODE_ENV=development, DB_NAME=envikons_local): po kopii zapasowej 008 zastosowana runnerem (58 ms) i sprawdzona w information_schema; kontrola przed 008 = 0. Produkcja: nie stosowano. Cofnięcie lokalne: odtworzenie kopii sprzed 008 razem z rejestrem.
- Pierwsze uruchomienie wymaga zakończonej 007, zatrzymanych zapisów i braku obiektów 008. Sprawdzić rejestr migracji oraz SHOW CREATE TABLE dla IncomingMails, MailDispatchAttempts i MailDispatches. Porównać kolumny i indeksy z plikiem 008.
- Przed 008 na produkcji, przy zatrzymanych zapisach, uruchomić poniższą kontrolę na schemacie 007. Wymagany wynik **0**. Przy wyniku dodatnim lub braku wiarygodnego wyniku wstrzymać wdrożenie i zgłosić właścicielowi. Zapytanie liczy wiadomości z kluczem kolizyjnym bez ochrony po 008. Uwzględnia również usunięte położenia OUT i ostrożnie zalicza wiadomości bez zachowanego położenia. Może objąć wysyłki spoza PS. Nie przypisywać ich automatycznie do prób. Bieżące potwierdzenia uzupełniane przez 008 są już chronione przez MailDispatches.IncomingMailId. Oryginalny Message-ID ponowionej próby pozostaje w próbie pierwotnej dzięki kluczowi obcemu z 007.

```sql
SELECT COUNT(*) AS unprotected_out
FROM IncomingMails im
WHERE im.MessageId LIKE '%@ps.collision>'
  AND (EXISTS (SELECT 1 FROM MailboxMessages mm
               WHERE mm.IncomingMailId = im.Id AND mm.Direction = 'OUT')
       OR NOT EXISTS (SELECT 1 FROM MailboxMessages mm WHERE mm.IncomingMailId = im.Id))
  AND NOT EXISTS (SELECT 1 FROM Letters l WHERE l.IncomingMailId = im.Id)
  AND NOT EXISTS (SELECT 1 FROM MailDispatches d WHERE d.IncomingMailId = im.Id)
  AND NOT EXISTS (SELECT 1 FROM MailDispatches d
                  WHERE d.MessageId = im.MessageId AND BINARY d.MessageId = BINARY im.MessageId)
  AND NOT EXISTS (SELECT 1 FROM MailDispatchAttempts a
                  WHERE a.MessageId = im.MessageId AND BINARY a.MessageId = BINARY im.MessageId);
```

- Po przerwaniu DDL bez wpisu 008 zachować kopię stanu, ustalić wykonane instrukcje i przy nadal zatrzymanych zapisach odtworzyć pełną kopię sprzed 008 wraz z rejestrem. Zweryfikować ponownie stan po 007 i uruchomić cały plik przez runner. Nie ponawiać częściowego ALTER ani nie stosować pełnego down do niepełnego schematu. Przy nowych zapisach po awarii wstrzymać odtworzenie do uzgodnienia odzyskania danych.
- Po kopii zapasowej zastosować src/letters/migrations/008_mail_visibility.sql przez yarn migrate:apply przed uruchomieniem serwera. Bez nowych zmiennych i zależności.
- Lokalnie sprawdzić EXPLAIN licznika, dostęp współpracownika, ukrycie i przywrócenie oraz odmowę dla koperty i kopii. Front musi obsłużyć potwierdzenie ryzyka duplikatu.
- Wycofać najpierw kod. Plik 008_mail_visibility_down.sql jest referencją, usuwa dane widoczności, powiązania prób z kopiami i oba indeksy. Zachować dane przed cofnięciem.

## 2026-12-19 – EAG-FID – uruchomienie Nysy

- Bez zmian schematu PS, zależności i klienta PS. Lokalnie uruchomić yarn typecheck oraz yarn test fidmanStart agentRouteTable agentAccessMap --runInBand.
- Najpierw wdrożyć FIDmana i PS z FIDMAN_NYSA_START=off. Po zgodzie ustawić na Heroku preview po obu stronach, odświeżyć mapę SB. Sprawdzić stan Nysy i wynik próbny, brak dostępu innym osobom i brak zmian danych.
- Po decyzji o uruchomieniu zapisu ustawić apply po obu stronach, PS na końcu. Po każdym zapisie sprawdzić wynik odczytem. Przy braku potwierdzenia nie ponawiać automatycznie. Wycofanie rozpoczyna się od off w PS, następnie w FIDmanie i odświeżenia mapy SB. Nie zmieniać ustawień pilota Test 0/1.

## 2026-12-19 – EAG-FID-2

- Bez zmian schematu PS, zależności i klienta PS. Najpierw wdrożyć FIDmana z obsługą propozycji, potem PS po sprawdzeniu migracji. Dotychczasowa konfiguracja pozostawia obie trasy propozycji wyłączone.
- Dopiero po zgodzie na udostępnienie ustawić w prywatnym FIDMAN_PILOT_JSON pole "proposals" na true dla osoby 125, kontraktów 186 i 188. Odświeżyć mapę SB. GET wymaga odczytu, POST wymaga zapisu PS. Zweryfikować trasy i blokadę zapisu kluczem ro. W pilocie sprawdzić wyłącznie uzgodniony szkic na danych testowych i brak zmiany zatwierdzonej wersji. Brak potwierdzenia zapisu wymaga odczytu stanu przed decyzją osoby o ponowieniu.
- Wycofanie przez usunięcie pola "proposals" i odświeżenie mapy SB. Nie kasować historii. Zachować odczyt dokumentów.

## 2026-12-19 – EAG-FID-1

- Wyłącznie odczyt przez PS dla właściciela 125 na Test 0 i Test 1. Bez zmian schematu, zmiennych i zależności. Najpierw potwierdzić wersję FIDmana i CI, potem wydać PS z kontrolą migracji.
- Sprawdzić stan wydania, proces web, mapę uprawnień, listę źródeł i zgodność wersji dokumentu. Po odmowie zakończyć próbę. Przy regresji wycofać najpierw obsługę tras PS do stanu 8ca2bf9.

## 2026-12-18 – Kolejka konfliktów SB

- Przed wdrożeniem wykonać kopię bazy. Sprawdzić yarn migrate:list, zastosować src/sbAccess/migrations/008_sb_conflicts.sql przez yarn migrate:apply i potwierdzić przez yarn migrate:verify. Bez zmian konfiguracji środowiska.
- Wdrożyć kolejno backend, panel PS i rdzeń SB. Zweryfikować na danych syntetycznych, że kierownik nie widzi fragmentów, administrator z prawem zarządzania SB rozstrzyga raz, a po zamknięciu Items jest NULL. Przy wycofaniu zachować tabelę i obsługę otwartych decyzji do potwierdzenia ich odbioru.

## 2026-12-16 – Second Brain 0.32.11

- Agent w silniku scala niezależne dopiski Markdown w cyklu automatycznym. Istniejąca pauza wymaga czystego katalogu i zgodnych wersji. Sprzeczne wartości, zmiana obu stron tego samego pola, usunięcia i zmiana odcisku wymagają kontroli. PS zgłasza właścicielowi konflikt, bez ujawniania treści.
- Zachować termin poprzedniego wydania do pełnej doby od nowego. Przed kolejnym wydaniem zaktualizować listę progów. Zweryfikować nowy i poprzedni próg, stan projektu i zawartość po drugiej stronie.
- Bez zmian schematu, zmiennych, zależności i klienta PS. Kontrole sbAccess, sbInstaller, build, migrate verify i stan procesu Heroku. Poprzedni kod 57449036. Manifest rdzenia jest publikowany oddzielnie, w razie regresji poprawka z wyższym numerem.

## 2026-12-18 – EAG_FIN-7, odczyt pilota przez PS

- Rozszerzenie o sześć sekcji wymaga zgodnego wydania API FIDmana przed PS. Bez nowych zmiennych, migracji ani zmian klienta PS. Po wydaniu sprawdzić obecność dwóch tras w ps_routes i stan mapy SB. Kontrolnie odczytać PŚP na obu dozwolonych umowach i odróżnić zerową liczbę wyników od awarii. Błąd odpowiedzi zatrzymuje próbę. W razie regresji wycofać rozszerzenie PS i FIDmana, odświeżyć mapę.

- Wydawać z main. Najpierw FIDman z weryfikacją właściciela, strony i umów testowych. W PS ustawić prywatnie FIDMAN_PILOT_JSON zgodnie z .env.example. Wymaga działającego połączenia synchronizacji. Brak ustawienia wyłącza pilota. Bez zmian bazy, klienta i instalatora.
- Po wydaniu i przy każdej zmianie konfiguracji sprawdzić stan wydania, migrate verify, ps_routes z filtrem fidmanPilot i mapę po synchronizacji SB. Odczytać przez ps_read tylko dwie umowy próbne dozwolone w mapie. Sprawdzić testy ukrycia trasy i odmowy. Przed go-live wyłączyć przez usunięcie FIDMAN_PILOT_JSON i odświeżyć mapę.

## 2026-12-16 – wysyłka pism (POCZTA_PROJEKTU-3)

- Po 006, przed aktualizacją backendu i zadania mail-sync, wykonaj kopię bazy. Sprawdź `yarn migrate:list`, zastosuj `src/letters/migrations/007_mail_dispatches.sql` przez `yarn migrate:apply`, sprawdź `yarn migrate:verify` i obecność tabel MailDispatches, MailDispatchAttempts, MailDispatchRaw oraz kolumny IncomingMails.ReplyTo. Lokalny test SQL up/down/up bez runnera nie rejestruje migracji. Przed użyciem runnera porównaj stan schematu i schemamigrations. Nie powtarzaj CREATE na istniejących tabelach.
- Zweryfikuj limit pakietu MariaDB (porcja binarna do 4 MiB plus protokół), miejsce na kopie i uprawnienia do bazy. Tymczasowe bajty i historia zawierają korespondencję. Bajty prób bez potwierdzonej kopii pozostają w bazie. Zmierz zużycie pamięci przy dwóch równoległych wysyłkach bliskich limitowi. Sprawdź synchronizację folderu Wysłane, dostęp do folderów pism i działanie mail-sync po restarcie.
- Bez dodatkowych zależności. Wymagany klient K4 w ENVI.ProjectSite. Ustaw `MAILBOX_SMTP_HOST` (587 STARTTLS), `MAIL_DISPATCH_MAILBOX_IDS` (numery po przecinku) i `MAIL_DISPATCH_RECIPIENT_ALLOWLIST` (wzorzec pełnego adresu Do i DW). Listy domyślnie puste. Na każdym środowisku przed zgodą właściciela tylko osobna skrzynka testowa z zarządzanym hasłem, syntetyczna wiadomość i konkretny adres testowy. Zawęź także `MAIL_SYNC_MAILBOX_IDS`. Zweryfikuj DKIM, stopkę, uprawnienie współpracownika i uzyskaj zgodę właściciela przed otwarciem pilotażu.
- Monitoruj SENDING starsze niż 15 minut, TO_CLARIFY, kopie PENDING oraz FAILED. Przejrzyj historię próby przed ręczną decyzją. Przy PARTIAL sprawdź odrzuconych Do, nie ponawiaj do wszystkich. Przy FAILED ustal liczbę i sumy kopii. Zadanie mail-sync ponawia wyłącznie kopie.
- Wyłączenie wysyłki przez wyczyszczenie listy adresatów. Przed cofnięciem wstrzymaj ruch i mail-sync, rozlicz wysyłki w toku, zabezpiecz historię i niepotwierdzone kopie. Preferuj powrót do poprzedniego backendu z pozostawieniem danych. Skrypt `src/letters/migrations/007_mail_dispatches_down.sql` kasuje szkice, historię, bajty i ReplyTo. Użyj go tylko po zgodzie na utratę tych danych i skoordynuj rejestr migracji. Sprawdź wynik przed włączeniem ruchu.

## 2026-12-16 – indeks i odczyt poczty projektów (POCZTA_PROJEKTU-2)

- Migracja `src/letters/migrations/006_mail_sync.sql`: `IncomingMails` do utf8mb4 (kolumny zmieniane jawnie, `MessageId` od razu `utf8mb4_bin`, `To` 1000 znaków), normalizacja historycznych Message-ID, nowe kolumny wiadomości (w tym `AgentRegisteredAt`, `SyncStatus`), `MailboxMessages` (z `RecipientAddresses`, `ToText` i `CcText` każdej kopii oraz `RetriedAt`), znacznik `IncomingMails.SyncWrittenFields` (treść i Do zapisane przez synchronizację), `MailboxSyncStates` (`LastAttemptAt` - ostatnia próba, `LastSuccessAt` - ostatnie doczytanie do końca), komentarz `Letters.IncomingMailId`. Zmiana przepisuje `IncomingMails`: wykonaj poza godzinami pracy.
- Przed wydaniem: kopia bazy, potem na produkcji trzy zapytania - pierwsze dwa mają zwrócić zero wierszy, inaczej wstrzymaj wdrożenie:
  1. kolizja przy zmianie porównania: `SELECT CONVERT(MessageId USING utf8mb4) COLLATE utf8mb4_unicode_ci k, COUNT(*) FROM IncomingMails GROUP BY k HAVING COUNT(*) > 1;`
  2. kolizja po normalizacji, z tym samym skróceniem SHA1 dla kluczy dłuższych niż 255 znaków co w migracji:
     `SELECT n.k, COUNT(*) FROM (SELECT IF(CHAR_LENGTH(CONCAT('<', REGEXP_REPLACE(REGEXP_REPLACE(MessageId, '\\s+', ''), '^<+|>+$', ''), '>')) > 255, CONCAT('<', SHA1(CONCAT('<', REGEXP_REPLACE(REGEXP_REPLACE(MessageId, '\\s+', ''), '^<+|>+$', ''), '>')), '@ps.long-message-id>'), CONCAT('<', REGEXP_REPLACE(REGEXP_REPLACE(MessageId, '\\s+', ''), '^<+|>+$', ''), '>')) k FROM IncomingMails) n GROUP BY CONVERT(n.k USING utf8mb4) COLLATE utf8mb4_bin HAVING COUNT(*) > 1;`
  3. wiersze bez autora (`EditorId IS NULL`): ``SELECT COUNT(*), SUM(Body = '' AND `To` = '') FROM IncomingMails WHERE EditorId IS NULL;`` - migracja oznacza jako wiersz skilla każdy wiersz z autorem albo z treścią lub adresatem; wiersz bez autora, treści i adresata zostaje nieoznaczony (tak wygląda wiersz zostawiony przez cofnięcie 006). Drugie pole ma być 0; inaczej przed wdrożeniem zdecyduj, czy to stare koperty skilla (wtedy ustaw im `AgentRegisteredAt` po migracji), bo nieoznaczone `_down` usunie, jeśli nie mają pisma.
  Następnie `migrate:list`, `migrate:apply`, `migrate:verify`; po migracji `MessageId` ma mieć `COLLATION_NAME = utf8mb4_bin` (information_schema.COLUMNS).
- `migrate:verify` na lokalnej bazie deweloperskiej kończy się błędem niezależnym od tej zmiany: baza ma zastosowane migracje skrzynek `src/mailboxes/migrations/006`-`008` (stan DB_ONLY - są w bazie, nie ma ich w kodzie tej gałęzi). Pochodzą z równoległej gałęzi `poczta-projektu` (POCZTA_PROJEKTU-1, rundy 2-3, commity `ba10300`, `24b0dab`), której nie ma jeszcze na `origin/main`. Migracja 006 poczty ma stan APPLIED bez rozbieżności. Przed wdrożeniem: jeśli `poczta-projektu` trafi na `main` pierwsza, ta gałąź musi ją zawierać, inaczej bramka `migrate verify` na Heroku zatrzyma wydanie tym samym błędem.
- Synchronizacja tylko czyta (IMAP EXAMINE, po UID, bez zmiany flag). Pierwszy przebieg pobiera całą historię skrzynek z hasłem PS (`PasswordVersion`), w kawałkach: ekran 20 s, skrypt `node build/scripts/mail-sync.js` (komenda dla harmonogramu Heroku, decyzja D1 należy do właściciela). Zmienne: `MAIL_SYNC_BUDGET_MS` (domyślnie 480000), `MAIL_SYNC_MAILBOX_IDS` (CSV zawężający, do testów), host IMAP z `MAILBOX_IMAP_*` z zapasem `BIURO_IMAP_*`. Bez nowych zależności. UID, którego serwer nie oddaje, zatrzymuje kursor folderu (opis w `LastError`), a skrypt kończy przebieg zamiast ponawiać.
- Nowe trasy: `POST /correspondence/sync`, `POST /correspondence/status`, `POST /correspondenceMessages`, `GET /correspondenceMessages/:id` (`?mailboxId=` - skrzynka oglądana) oraz `.../attachments/:part` (`?preview=1` - 415 dla pliku, którego bajty nie są PDF ani obrazem), `PUT .../case`, `PUT .../letter`, `POST .../confirmSent`. Lokalna baza deweloperska zawiera skrzynki produkcyjne: lokalnie zawsze zawężaj `MAIL_SYNC_MAILBOX_IDS`.
- Cofnięcie - w tej kolejności (poprzednia rewizja produkcji `e85c202` przy obecnych tabelach oddaje duplikat razem z kopertą wiadomości ze skrzynki projektu, więc nie może działać na niecofniętej bazie):
  1. zatrzymaj dostęp i synchronizację: tryb serwisowy albo `heroku ps:scale web=0`, wyłącz zadanie harmonogramu `mail-sync`, poczekaj na koniec trwającego przebiegu;
  2. ręcznie `006_mail_sync_down.sql` i usunięcie wiersza 006 z `schemamigrations` (runner nie wykonuje `_down`);
  3. sprawdź wynik: nie ma tabel `MailboxMessages` i `MailboxSyncStates` ani kolumn `SyncStatus`, `AgentRegisteredAt`; liczba wierszy `IncomingMails` z `EditorId` nie mniejsza niż przed wdrożeniem (cofnięcie usuwa tylko wiersze założone przez synchronizację); `migrate:verify` bez 006;
  4. dopiero wtedy poprzednia rewizja backendu i przywrócenie ruchu.
  `_down` usuwa wiersze zsynchronizowane bez pisma (odtwarzalne ponownym przebiegiem), a w pozostałych czyści dokładnie treść i Do oznaczone w `SyncWrittenFields` - także w wierszu przejętym przez skill i w dawnej kopercie uzupełnionej synchronizacją; treść wpisana przez skill zostaje. Usuwa tabele i nowe kolumny. Celowo NIE cofa utf8mb4, długości `To` ani binarnego `MessageId` - stary backend działa z tymi typami. Wiersz pod kluczem pochodnym, który po cofnięciu został przy piśmie (bez treści i odcisku), po ponownym 006 nie łączy się z wiadomością: ta trafia pod kolejny klucz pochodny, a pismo zostaje przy pustej kopercie (świadome ryzyko: bez łączenia różnych treści). Ponowne wykonanie 006 na bazie z wcześniejszą wersją 006 wymaga najpierw `_down` tamtej wersji (`CREATE TABLE IF NOT EXISTS` nie dodaje kolumn). Próba na świeżej kopii produkcji (osobna baza lokalna, usunięta po próbie): 2026-12-16, runda 4 - trzy zapytania kontrolne 0/0/0, up -> synchronizacja -> down -> up, `migrate:verify` pomyślne po obu up.

## 2026-12-15 – Second Brain 0.32.10

- Instalator i alarmy listy aktywnych dostępów. Przy każdym wydaniu ustawić SB_CORE_RELEASE według czasu publikacji manifestu. Po 24 h sprawdzić potwierdzenie sbVersion i brakujące raporty. Pauzy sprawdzać od razu. Przy braku raportu API zwraca healthAlerts, dotychczasowy klient pokazuje brak raportu.
- Bez zmian schematu, zmiennych, zależności i klienta. Sprawdzić testy sbAccess i sbInstaller, kompilację i weryfikację migracji. Po wdrożeniu porównać aktywną rewizję Heroku. Poprzedni kod 918c2cda, konfiguracja v713. Manifest rdzenia jest publikowany oddzielnie.

## 2026-12-15 – Second Brain 0.32.9

- Instalator ENVI-SB-instalator.cmd, SHA256 c506bab63c2f48e72d812bb6f7ce62a15f20bd045529eeae92f99a54c5866018. Po wdrożeniu sprawdź wersję przez GET /sbInstaller/info i aktywną rewizję Heroku. Pobieranie pakietu zmienia token urządzenia.
- Uprawniony komputer osoby z prawem zapisu może otrzymać jej dane autora Git w odpowiedzi na pytanie o raport. Imię, nazwisko i służbowy adres trafiają do historii przy zapisie. Brak danych nie wstrzymuje raportu. Sprawdź raport po aktualizacji i osobno wynik synchronizacji projektów oraz pobrania zasad.
- Bez zmian schematu, zmiennych środowiska, zależności, klienta PS i Pages. Weryfikacja produkcyjna 113 migracji, 0 oczekujących, 0 rozbieżności. Kontrola typów, kompilacja, testy dostępu 328/328 i instalatora 35/35 na Node 22.23.3. Wysyłka na main uruchamia wdrożenie Heroku z kontrolą migracji. W razie regresji poprzednia wersja PS to v711 f99784f6. Wydanie rdzenia ma oddzielny manifest.

## 2026-12-14 – podpis plików z podpisem zaufanym i z Acrobata

- PS przyjmuje do kolejnego podpisu PDF-y z podpisem zaufanym gov.pl oraz pliki podpisane w Acrobacie z nieaktualną tablicą podpowiedzi linearyzacji. Zmienione i uszkodzone pliki nadal odrzuca. Bez zmian bazy, zmiennych Heroku, zależności, klienta PS i programu Windows.
- Przed wysłaniem na `main` potwierdź pustą kolejkę podpisów i testy `src/signing`. Po wydaniu sprawdź aktywną rewizję Heroku i działanie API. Odbiór z kartą: pismo z załącznikiem podpisanym wcześniej przez współpracownika. W razie regresji poprzednia wersja to v710 (`489e7ee7`).

## 2026-12-14 – instalator Second Brain 0.32.7

- PS wydaje plik `ENVI-SB-instalator.cmd` o SHA-256 `833D89AF940A677DD8E5799AE0832A05231AC239E25CE66519D0262E64C100DA`. Zmieniły się dwa oznaczenia wersji. Instalator ma ten sam kod co 0.32.6. Bez zmian bazy, zmiennych Heroku, klienta PS i zależności lokalnych.
- Przed wysłaniem na `main` sprawdź `yarn migrate:verify` i testy `src/sbInstaller`. Po wydaniu potwierdź aktywną rewizję Heroku i działanie API. Wersję sprawdza uprawniona osoba w PS. Pobranie pakietu zastępuje token komputera. W razie regresji poprzednia wersja to v708 (`371a44d5`).

## 2026-12-13 – prośba o raport SB i instalator 0.32.6

- Lista dostępu pokazuje datę prośby również przed pierwszym raportem. Dotychczasowy klient zachowuje pole w raporcie. Panel z datą wydaje osobno ENVI.ProjectSite.
- Instalator 0.32.6 ma SHA-256 `60717021C1D4D13BE8AA4A9E8B448638710C4B9AA6CA44C803816065144A28C9`. W PS zmienia się wersja w nagłówku. Nie trzeba zmieniać ustawień Heroku, zależności ani bazy. Przed wydaniem `yarn migrate:verify` potwierdził 113 migracji bez różnic.
- Po wysłaniu na `main` sprawdź aktywną rewizję Heroku i dostęp do informacji o wersji oraz listy SB. Nie pobieraj pakietu w ramach testu, bo zastępuje token. W razie regresji poprzednia wersja to v707 (`2c5b2f1e`).

## 2026-12-07 – podpis eksportów Google Docs w PS ENVI

- Publikacja backendu na Heroku przez `main`. Etap `release` uruchamia `migrate verify`. Porównanie rejestru bazowego z kodem potwierdziło 113 zgodnych migracji. Wydanie nie wymaga migracji, zmian konfiguracji ani aktualizacji programu Windows.
- Przed pushem potwierdź pustą kolejkę podpisów. Po wydaniu sprawdź status tej rewizji, odczyt informacji o programie podpisu oraz próbę kartą przy piśmie Chocianowa nr 6850.
- Przed wydaniem przeszło 471 testów podpisu, kompilacja, kontrola typów oraz przygotowanie trzech wcześniej odrzuconych źródeł. W razie cofnięcia przywróć poprzednią rewizję backendu `d6dc97d`.

## ENVI Podpis 1.4.8 - zabezpieczone PDF-y

- Przed wydaniem wykonaj kopię tabel `SigningJobFiles` i `DocumentSignatures`. Sprawdź `yarn migrate:list`. Gdy lista zawiera wyłącznie oczekiwane migracje wydania, zastosuj `src/signing/migrations/006_signing_protected_pdf.sql` przez `yarn migrate:apply` i potwierdź stan przez `yarn migrate:verify` przed publikacją backendu. Nowy backend odczytuje nowe kolumny również dla starszych klientów.
- Zależność QPDF jest ładowana z paczki Yarn jako WebAssembly. Heroku używa dotychczasowych zmiennych i Node, a nowa biblioteka nie wymaga pakietu systemowego. Zgodny wstecz interfejs PS może zostać opublikowany niezależnie od aktualizacji programu Windows.
- Przy wycofaniu najpierw przywróć starszy backend. Zachowaj kolumny audytu, jeżeli są już w nich dane. Przed ewentualnym użyciem pliku `006_signing_protected_pdf_down.sql` wyeksportuj skróty źródeł i przyczyny pominięcia.
- 2026-12-04: migracja 006 zastosowana na produkcji (envi-konsulting.kylos.pl/envikons_myEnvi) po kopii `C:/systems-dev/ps-envi/backups/pre-sig006_20261204-1245.sql`; verify PASS, kolumny potwierdzone w information_schema. Instalator 1.4.8.0 w `assets/signing/EnviPodpis.exe`, SHA-256 `04F7103781C6A0FC2A40447E682A7D2864A139AC1824C7594F57DC9804615163`. MIN_PROGRAM_VERSION bez zmian.

## 2026-12-04 - ENVI Podpis 1.4.7

- Program pokazuje numer i nazwę pliku na etapach przygotowania, weryfikacji podpisów, sprawdzania folderów i zapisu kopii. Przed PIN-em użytkownik potwierdza podpis przygotowanych plików, jeśli część została pominięta. PS pokazuje pominięte pozycje i liczy podpisane kopie.
- Instalator `assets/signing/EnviPodpis.exe` ma wersję 1.4.7.0 i SHA-256 `F082F5DA0FC0EE3E019C7848537D7CCB578AD1A798D806A706E411ADEAE9922E`. Klient 1.4.6 nadal korzysta z odpowiedzi JSON. Wydanie używa dotychczasowej konfiguracji Heroku, schematu bazy i minimalnej wersji klienta.
- Odczyt rejestru na kylos potwierdził zgodność nazw i sum 112 migracji. Sprawdź kolejkę podpisów przed publikacją. Opublikuj zgodny wstecz interfejs przez GitHub Pages, potem backend przez Heroku z bramką `migrate verify`. Potwierdź obie rewizje na produkcji. Po publikacji można zaktualizować Windows przy zamkniętym programie. Do cofnięcia aktualizacji lokalnej służy opcja `/rollback` instalatora.


## 2026-12-04 - ENVI Podpis, podpis całej paczki w jednym zleceniu

- Serwer przyjmuje wybrane pliki bez limitu liczby pozycji i potwierdza każdy podpis przed wysłaniem kopii na Dysk Google. Sprawdzone PDF-y przechowuje tymczasowo na dysku procesu i sprząta po zakończeniu.
- Przygotowanie może odnowić ważność trwającego zlecenia. Po przygotowaniu użytkownik ma 10 minut na dokończenie podpisu. Wydanie Windows 1.4.6 współpracuje z tym samym protokołem.
- Sprawdzono programowy podpis 24 PDF-ów w jednym zleceniu, podgląd 24. pozycji i zgodność 112 migracji. Po wydaniu potwierdź wersje interfejsu i serwera oraz odbierz próbę kartą na rzeczywistych dokumentach. Cofnięcie serwera przywraca poprzedni komunikat i limit w interfejsie.


## 2026-12-04 - ENVI Podpis, błąd czasu odpowiedzi przy dużej paczce

- Zmiana dotyczy serwera Heroku. Wydanie Windows 1.4.6 obsługuje podtrzymywaną odpowiedź JSON. Przetestowano długie przygotowanie oraz zapis, szybkie i późne błędy oraz cztery scenariusze programu Windows z kluczem testowym.
- Po wydaniu sprawdź aktywną rewizję Heroku i przebieg zlecenia, którego przygotowanie lub zapis trwa ponad 30 sekund. W razie cofnięcia przywróć poprzednią rewizję serwera.


## 2026-12-04 - ENVI Podpis, podfoldery i Word w pismach i ofertach

- Interfejs publikuje GitHub Pages z gałęzi master, a serwer publikuje Heroku z gałęzi main. Wdróż interfejs przed serwerem, ponieważ obsługuje odpowiedzi obu wersji API.
- Wydanie używa istniejącej konfiguracji Heroku i konta Google PS. Obowiązuje wersja protokołu obsługiwana przez wydanie Windows 1.4.6. Przed wysyłką zweryfikowano 112 migracji na bazie produkcyjnej, z zerem oczekujących migracji i rozbieżności.
- Po wydaniu sprawdź status publikacji dokładnie tych rewizji. Odbiór z kartą obejmuje paczkę z podfolderu oferty lub pisma, w tym DOCX, oraz odczyt podpisanej kopii w folderze źródła. W razie cofnięcia przywróć kod serwera, a następnie interfejsu.


## 2026-11-22 – BNK B8, korekty dat operacji bankowych

- Przed wdrożeniem zachować kopię bazy. Import może zmienić daty, odcisk i opis istniejącej operacji oraz przeliczyć datę wpłaty na fakturze. Rekord operacji i przypisania wpłaty zachowują identyfikatory.
- Tylko wyciąg o późniejszej dacie końcowej może zmienić istniejącą operację. W kontroli po imporcie sprawdzić kolejność obu wersji, datę wpłaty i widoczność niejednoznacznych operacji w kolejce „Do decyzji”.
- Migracja `src/bankSync/migrations/003_normalize_bank_transfer_import_state.sql` przenosi daty wersji i flagi sprawdzania do kolumn `BankTransfers`. Na czas wdrożenia włączyć tryb serwisowy i zatrzymać uruchamianie zaplanowanych oraz ręcznych zadań bankowych. Poczekać na koniec rozpoczętych importów i przeliczeń, potem zatrzymać instancje starego backendu i procesy robocze korzystające z tabel bankowych. Przy zatrzymanych procesach wykonać `yarn migrate:apply` i `yarn migrate:verify`. Wdrożyć i uruchomić nowy backend po zielonej bramce release Heroku. Po kontroli kolejki i przywracania wpływów wznowić ruch i zadania.
- Lokalnie wykonano 003 na `development`, `localhost/envikons_local`. Runner potwierdził 110 migracji, 0 oczekujących, 0 rozbieżnych. Sprawdzono pięć kolumn i przeniesienie jednego starszego obiektu JSON. Liczby operacji oraz przypisań wpłat były takie same przed migracją i po niej.
- W razie wycofania do wersji czytającej stan z JSON-a odtworzyć go z nowych kolumn przed ponownym uruchomieniem starego kodu. Zatwierdzone aktualizacje operacji odzyskać z kopii sprzed importu po ich identyfikatorach, a następnie przeliczyć wpłaty na powiązanych fakturach.

## 2026-11-22 - wydanie ENVI Podpis 1.4.6

- Po przekroczeniu limitu czasu odpowiedzi serwer może dokończyć zapis. W 1.4.6 program po niejednoznacznej odpowiedzi odczytuje stan tego samego zlecenia przez maksymalnie 2 minuty. Jeśli PS w tym czasie nie potwierdzi wyniku, program kieruje użytkownika do wyniku zlecenia w PS.
- Instalator `assets/signing/EnviPodpis.exe`, SHA-256 `6F0F6C0A9910CA5822BDEBB6F629775575A58C5A5804C40861A3E27A0024AD9B`. Użytkownicy aktualizują go z Narzędzi PS ENVI. Cofnięcie dystrybucji przez ponowne wydanie poprzedniego instalatora 1.4.5. Instalator zachowuje dotychczasową wersję lokalną do cofnięcia.
- Push na `main` uruchamia Heroku i `migrate verify`. Porównanie odczytowe z rejestrem produkcyjnym potwierdziło zgodność nazw i sum 109 migracji. Wydanie wykorzystuje obecne ustawienia Heroku, schemat bazy, minimalną wersję klienta i wersję frontendu.

## 2026-11-22 - wydanie ENVI Podpis 1.4.5

- Instalator w `assets/signing/EnviPodpis.exe`, SHA-256 `84974A679166F2CBC35BD9B14A97E88D3CBDAD73BD2C18FDC7605E83E6117D85`. Odczyt osadzonej paczki potwierdził 3552 pliki oraz wersję 1.4.5 aplikacji. Aktualizacja użytkownika odbywa się przez instalator z Narzędzi PS ENVI.
- Push `main` uruchamia wdrożenie Heroku i `migrate verify`. Porównanie odczytowe z bazą produkcyjną potwierdziło zgodność nazw i sum wszystkich 107 migracji. Wydanie nie wymaga zmian schematu, ustawień Heroku, zmiennych środowiskowych, minimalnej wersji klienta ani publikacji frontendu.
- Cofnięcie dystrybucji: przywrócenie poprzedniego commita lub zweryfikowanego instalatora 1.4.4 w kolejnym wydaniu. Test aneksu wykonano lokalnie kluczem programowym, z zachowaniem obu wcześniejszych podpisów i bajtów źródła.

## 2026-11-22 – BNK B1, rozliczenie faktur sprzedaży

- Migracja `src/invoices/migrations/012_derive_sales_invoice_payment.sql` (kolumny `PaidManually` 0/1/2 i `StatusBeforePayment`, znacznik 1 dla oryginałów „Zapłacona”). Lokalnie na odświeżonej `envikons_local`: 2945 oryginałów „Zapłacona” = 2945 znaczników = 2945 `PAID`, `verify` przeszło.
- Migracja nie ma skryptu cofającego: przed zastosowaniem na produkcji kopia tabel `Invoices`, `BankTransfers`, `PaymentAllocations`; cofnięcie = odtworzenie kopii. Kolejność: kopia -> `migrate apply` -> push kodu.

## 2026-11-22 – BNK B0

- Opcjonalne `BANK_OWN_ACCOUNTS` zastępuje listę domyślną. Przy zmianie wartości porównaj ją z rachunkami z wyciągu.
- Weryfikacja lokalna obejmuje testy bankSync i faktur oraz odczyt `envikons_local`. Zmiana nie wymaga migracji.

## 2026-11-18 - ENVI Podpis 1.4.4 w PS ENVI

- W Narzędziach PS ENVI udostępniono kompletny instalator w `assets/signing/EnviPodpis.exe`. SHA-256 `982D4B6F4A0FAF37DD96FE000454B4E2C29B0FE44726017141ECE3B3579BC69E`. Wydanie obejmuje lokalnie odebraną poprawkę kontroli wcześniejszych podpisów z 1.4.3.
- Konfiguracja Heroku, schemat bazy i minimalna wersja klienta pozostają bez zmian. Przed wydaniem porównano 106 migracji z produkcyjnym rejestrem, bez rozbieżności. Push na aktualne `main` uruchamia wdrożenie Heroku wraz z kontrolą `migrate verify`.
- Pakiet zawiera 3552 zweryfikowane pliki. Sprawdzono lokalną aktualizację 1.4.3 → 1.4.4 i zachowanie kopii 1.4.3. Cofnięcie dystrybucji w PS wymaga przywrócenia poprzedniego instalatora w odrębnym wydaniu.


## 2026-11-17 — PS-MC: scalenie kamieni, przygotowanie wydania

- Kod wprowadza współdzielenie i łączenie kamieni wraz z historią operacji. Zakres schematu: migracje 002–010 w katalogu kamieni milowych.
- Przed wdrożeniem sprawdź rejestr oraz schemat bazy docelowej, przygotuj kopię i plan zastosowania wyłącznie brakujących migracji. Wydanie Heroku sprawdza rejestr przez `migrate:verify`.
- Sprawdź pełny przebieg na zgodnych wersjach backendu i frontendu w środowisku testowym. Przy wycofaniu kodu wstrzymaj zapisy i zachowaj dane oraz historię wykonanych łączeń.

# Post Change Checklist

Use this file for every change that impacts DB, environment variables, or deployment.

This file is the active operational index, not a full rollout log.

Keep only recent entries here. Move older entries to quarterly archive files under `documentation/team/operations/post-change-checklist-archive/`.

## 2026-11-17 - Office-year isolated integration

- Owner authorized local feature commits and integration of current backend287a82d/frontend4897bf02 into codex/office-year-rollover only. Original working copies, production data, push and deployment excluded.
- Dependency refresh: registry download unavailable; copied existing local node_modules into isolated worktrees after exact package.json/yarn.lock hash comparison, no junctions or source mutation. Builds used the isolated frontend for the help snapshot. No server, DB/Google write, live UI smoke or migration was run in this integration.
- Prior verified feature snapshots: backend502b4b3/frontend060a4b5b. Config and operational-history conflicts retain both sides; current mileage access policy must remain intact.
- No migration or external write executed. Existing YR-6 production gates remain pending. Integration verified: 608 backend tests (including current access policy and six new mileage access regressions),16 frontend tests and both builds PASS (128.18s/190.99s). Bounded fallback integration review APPROVE,1 pass; no new P0/P1. Feature-only diff checks PASS,26 backend and8 frontend feature files hash-match the pre-merge commits; current role policy and both config/history groups retained.

## 2026-11-17 - ENVI Podpis 1.4.3, aktualizacja lokalna

- Instalator `desktop/envi-podpis/bin/installer-pm53Qv/EnviPodpisSetup.exe`, SHA256 `1C3CE88A412BDFC050C7245DCAED1BA96C4E0E9F9329731F6763F3294CCECE9E`. Aktywna wersja 1.4.3.0. Wersja 1.4.2.0 zachowana w `%LOCALAPPDATA%/ENVI/Podpis.previous`. Porównano po 3552 pozycje manifestu, bez rozbieżności. Skrót i protokół PS wskazują nowy EXE.
- Przegląd ograniczonego diffu APPROVE, jedna iteracja. Weryfikacja PASS: 91 testów podpisu, test paczki PDF, 11 kontroli obiegu Windows, 3 kontroli ekstrakcji i 33 kontrole instalatora. Zainstalowany silnik dodał trzeci podpis testowy do protokołu z Nowego Targu, zachował oba wcześniejsze podpisy i odrzucił celowo zmienione dane przed podpisaniem.
- Cofnięcie lokalne przez `EnviPodpisSetup.exe /rollback`. Test kluczem programowym. Publikacja i próba kartą poza tą aktualizacją lokalną.

## 2026-09-24 - YR-6 controlled office-year release checklist (NOT executed)

Local validation/preparation only; YR-6 closure is not production readiness or release authorization. No commit, push, merge, deployment, source DB mutation or original Google write occurred.

- [ ] Record a separately authorized release window, operator, exact backend/frontend revisions and restore points. Pause office writes during cutover; retain a backup of configuration, scoped DB tables and original office spreadsheets including formulas, formatting, ownership and retry metadata. Keep private file IDs and credentials in the restricted release record, not this checklist.
- [ ] Audit production identities read-only: PETTY_CASH_SPREADSHEET_ID and POSTAL_REGISTER_SPREADSHEET_ID must identify the intended originals. Verify the unique December 2026 cash aggregate, working sums and numeric balance, plus the postal source header/first-block/merge layout. Missing December blocks opening; never substitute an earlier month.
- [ ] Verify MILEAGE_YEAR_FOLDER_ID, MILEAGE_SEED_SPREADSHEET_ID, MILEAGE_SEED_YEAR=2026 and MILEAGE_SEED_SERIES=7. Confirm exact folder membership, a single seed file, exact Cars.Id-to-sheet-gid mapping and J=fueling date/K=odometer headers. Confirm the next name is 08. Ewidencja przebiegu pojazdów 2027 ENVI SC and no ambiguous candidate exists. Development Cars pointers differ from originals; do not copy them or silently repair production identities. All retained Cars participate, including IsActive=0; both-null new cars have no invented history. Resolve any partial/mismatched pointer before activation. Read-only Drive review on 2026-11-24 found a trailing space in the production 2026 file title. Before activation, remove that space on the existing file and keep its ID. The configured seed title must match the exact numbered name.
- [ ] Verify the existing OAuth principal (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, REFRESH_TOKEN) can access the audited files/folder; inspect presence/permissions without printing secrets. Confirm production DB target privately. Keep NODE_ENV=production and ENABLE_DEV_LOGIN disabled; test credentials/TEST IDs must not enter production.
- [ ] After separate DB authorization, apply only src/mileage/migrations/002_create_mileage_years.sql with the migration runner scoped to that file so it records the checksum in SchemaMigrations. The Heroku release command only verifies the migration ledger. Before publishing, inspect actual columns, InnoDB engines, unique year/car and year/gid keys and the non-cascading history constraints. Do not bulk apply or baseline unrelated pending migrations/checksum drift. IF NOT EXISTS is not schema verification. Retain existing Cars and legacy history; do not prefill mappings by guessed identity.
- [ ] Confirm exactly one Node writer for the cash/post pair, including one-offs/workers; otherwise provide and verify shared serialization before release. All mileage writers must share the same DB and folder lock domain. Coordinate direct human Sheets edits outside application locks. Assess full mileage snapshot latency/quota and check that the new postal register inherited the widths of columns A–H and that dates and amounts display correctly. Cash column widths remain a separate presentation limitation.
- [ ] Deploy the backend to Heroku erp-envi after migration/config checks and confirm its release. Then publish the matching frontend using the GitHub Pages workflow on master and record both revisions. Verify that mileage rejects future trip dates according to Europe/Warsaw and accepts today and earlier dates in supported annual files. The date restriction introduces no additional migration or config variable. No GET/page opening is an annual preparation action. Do not run a production entrypoint locally as a smoke shortcut.
- [ ] Obtain explicit live-write authorization with exact business records/year/files before first-write smoke. Use an approved real transaction, never a dummy accounting record: first cash entry and month totals, postal block1 plus exactly one matching cash row, and each car's first trip Lp1 with approved opening reading. Read back dates, amounts, links, numbering, ownership and folder/mappings; replay unchanged requests with the same identifiers and confirm no duplicates. Retain before/after evidence privately. A new car without history uses manual opening; late historical mileage corrections remain manual in Sheets without automatic reconciliation or rewriting later trips.
- [ ] On partial/unknown outcome, pause new submissions and read back both postal/cash sides or mileage request metadata. Retry the unchanged document/payload and same request ID only after examining the reported state. Preserve PLANNED/CREATING evidence, operation marker and candidate files. Unknown Drive create with no visible candidate, duplicate candidates, ownership mismatch or conflicting content requires operator inspection; never reset state, invent a replacement, erase a candidate or overwrite data automatically.
- [ ] Rollback: pause office writes; restore the coordinated application versions and audited configuration, retaining all annual files/tabs, rows, MileageYears/MileageYearCars and retry metadata. Do not drop migration002 or delete financial/history records. Old mileage code follows legacy pointers and cannot safely resume dated new-year writes without a separately reviewed recovery plan; keep office writes paused until routing is verified. Reconcile partial records under separate authorization; verify retained history and resume only after readback. Scratch cleanup remains separate and is not authorized here.

Validation evidence: existing YR2-5 creation/failure tests plus fresh YR6 read-only reconciliation PASS: cash2026 twelve months/cash2027 five months/December reference, postal7 unique blocks with7 matching cash rows/21 merges/7 sums, mileage2027 trip counts3/2/2 with7 retry markers, DB2026/2027 READY and2+3 mappings. Final existing backend216 tests/frontend16 tests and both builds passed; no code changed in YR6, so builds were not repeated. Local UI used intercepted synthetic APIs, not full production DB E2E. Final bounded fallback review APPROVE, no P0/P1; known P2 widths/snapshot cost and P3 dense formatting retained. Detailed expected/observed matrix stays in the isolated vault progress; redacted evidence is local TEMP/office-year-yr6-*-evidence.json. PR checklist: no PR or release created.

## 2026-09-24 - YR-5 dated mileage trips (isolated pre-release)

- DB/ENV: no new migration or environment key; YR-4 migration002 and verified configuration remain prerequisites. SELECT-only use of existing ps_office_year_scratch in this checkpoint; no source DB refresh or mutation.
- Release: deploy matching backend/frontend only after YR-6 and separate authorization. Every mileage writer must use the same DB/folder advisory lock. Human edits in Google Sheets are outside this lock. GET does not prepare annual structures; an uncreated destination has no link.
- Recovery: retry the unchanged request with the same request ID. New frontend forms generate a new ID; legacy clients without one deduplicate identical trip payloads. Retain row developerMetadata along with rows/files on rollback, since it carries retry evidence. A failed metadata read means unknown, not absent. No automatic comparison/reconciliation of late prior-year corrections; manual start readings remain editable and recorded later trips remain untouched.
- Verification: 216 impacted backend tests and 16 focused frontend tests PASS; local browser proved dated readings/links, race handling, preserved manual date after failure, same-ID retry, Lp1 success, fuel handoff and mobile new-car manual start. Final backend build261.32s/frontend build175.43s,9 real scratch checks and two-pass dispatcher review APPROVE; fresh independent final Google readback PASS; YR-5 CLOSED. Synthetic browser APIs are not full-app source DB/Google smoke.
- Scope: two retained TEST mileage files only, original files/working copies protected. No new files/schema, cleanup, commit/push or deployment. Preserve scratch evidence for YR-6. PR checklist: no PR; rollout/rollback/DB/env boundaries recorded here.

## 2026-09-24 - YR-4 annual mileage identity (isolated pre-release)

- DB: additive scoped src/mileage/migrations/002_create_mileage_years.sql; apply and verify separately before enabling the matching code. No bulk migration/baseline. Historical car identity must survive removal from Cars; retain annual evidence on rollback.
- ENV: MILEAGE_YEAR_FOLDER_ID, MILEAGE_SEED_SPREADSHEET_ID, MILEAGE_SEED_YEAR, MILEAGE_SEED_SERIES. Verify exact source folder/year/file/tab identity and numbering before activation. Current local legacy pointers refer to development copies, so they are not proof of original-file identity. Never guess or silently replace a historical mapping. New cars with both pointers null have no inferred historical tab.
- Scope: deterministic local ps_office_year_scratch (synthetic Cars plus migrations001/002) and two new synthetic TEST mileage files inside the retained TEST folder. Reuse these targets for subsequent verification; no source DB or original Google mutation, cleanup, commit/push or deployment.
- Validation: 186 module tests, final build 60.32 s, independent 27 tests, 9 real synthetic checks and independent DB/Google readback PASS; bounded review APPROVE. Retained 2 historical and 3 new mappings, no source data copied. No UI change in this checkpoint.
- Recovery: retain pending operation evidence and all created files. Retry can recover a matching owned file after an ID-save failure. An unknown create outcome with no visible candidate, duplicate year candidates, changed ownership or nonempty pending structures requires operator inspection; do not create replacements or erase data blindly.
- Deploy/rollback: remaining YR-5/6 and separate release authorization required. Preserve annual files/mappings on code rollback and Cars deletion. Earlier cash/post single-writer gate remains; mileage serializes against the same configured DB/folder. P2: full snapshot reads need quota/latency assessment before release. PR checklist: no PR; DB/env/deploy/rollback recorded here.

## 2026-09-24 - YR-3 postal rollover (isolated pre-release)

- Scope: isolated worktree, existing synthetic TEST cash and one new synthetic TEST postal file only. No source DB change, original Google mutation, new env key, commit/push or deployment.
- Release gate: remaining office-year checkpoints and separate owner rollout authorization. Confirm one Node writer process for both configured files or provide shared serialization. Concurrent human spreadsheet edits remain outside the application lock.
- Recovery: retry the same document and unchanged dispatch after a partial or unconfirmed outcome. Conflicting contents require explicit spreadsheet correction. Retain annual tabs and all financial rows on code rollback; never delete populated tabs to undo deployment. Scratch cleanup not authorized.
- Validation: 159 module tests, final build (48.53 s), independent 50 focused tests and bounded review APPROVE. Local intercepted browser confirmed a visible partial result, retained form and enabled retry. Eleven unique real Google synthetic checks PASS, including two-file recovery and merges. No full app/source DB smoke claimed. P2: source column widths are not copied.
- PR checklist: no PR. DB/env N/A; deploy and rollback gates documented here.

## 2026-09-24 - YR-2 cash rollover (isolated pre-release)

- Scope: local worktree and dedicated synthetic Google TEST file only. No production deployment, source DB change, original Google mutation, commit or push. No new env key or migration.
- Release gate: complete the remaining office-year plan checkpoints first, then obtain separate rollout authorization. Before enabling writes, confirm exactly one Node writer process for the configured cash file or provide shared serialization. Current concurrency tests do not prove safety between processes or simultaneous human edits.
- Owner requirement: opening cash balance must reference a valid, unique December aggregate; missing or erroneous December blocks. Earlier-month fallback is forbidden.
- Validation: 136 module tests, 11 real synthetic Google checks and final yarn build (26.65 s) PASS; dispatcher independently repeated 49 focused tests and approved bounded review. Private TEST identity/evidence remains on the laptop. Source column widths are not copied (P2 presentation limitation).
- Rollback: revert only the scoped application changes; retain any created annual tabs and real financial rows. Never delete a populated tab to undo application deployment. Missing/inconsistent existing structures require explicit spreadsheet correction, not automatic overwrite.
- PR checklist: no PR created. DB/env N/A; deployment constraints and recovery are stated here. Scratch deletion is not authorized by this checkpoint.

## 2026-11-02 - ENVI Podpis 1.4.0: lokalna instalacja

- Owner jawnie zatwierdzil konkretny build 1.4.0 / installer-s3nxr4 z zachowaniem obecnej 1.3.1 do cofniecia. Instalator SHA256 B1390971C44ED63961064568EB5D3774E2B5C48880EBFAAE96E27901A7759A25, /silent exit 0.
- Niezalezny odczyt: aktywna 1.4.0.0, poprzednia 1.3.1.0 w %LOCALAPPDATA%/ENVI/Podpis.previous; po 3552 pliki manifestu zweryfikowane w obu wersjach, 0 roznic. EXE i manifest poprzedniej wersji zgodne z odczytem sprzed instalacji. Skrot pulpitu, ikona i komenda protokolu PS zgodne z aktywnym EXE.
- Dowod: C:/Users/oram/dev/envi-podpis-folders-proof/installed-acceptance-20261102.json. Cofniecie: zatwierdzony EnviPodpisSetup.exe z installer-s3nxr4 z parametrem /rollback (wylacznie w razie odrebnego zlecenia, nie wykonywano na aktywnej instalacji).
- DB/ENV/backend/Heroku/frontend i assets/signing: bez zmian; bez commita/pusha i publikacji. Nie wykonywano podpisu karta ani operacji na rzeczywistym Dysku lub poczcie. Osobisty odbior karty/Dysku pozostaje odrebny w planie obiegu SB.

## 2026-11-02 - CHT: zapraszanie osob z bazy do pokoju

- Owner zlecil naprawe zgloszenia Agnieszki Brodziak i wydanie; doprecyzowal wielokrotny wybor istniejacym PersonSelector, takze przy rejestracji. Google blokuje dodawanie osob przez zewnetrzne konta Gmail (https://support.google.com/chat/answer/13340792?hl=en); sama zmiana prywatnosci nie usuwa tej przeszkody.
- Bez migracji, zapisow produkcyjnej bazy i zmian ENV. Produkcyjne migrate verify: 92 migracje, pending=0, drift=0. Wydanie backendu przed frontendem; frontend wymaga osobnego pusha na master i zielonego Pages.
- Backup kodu przed wydaniem: C:/Users/oram/dev/ps-chat-proof/backend-before.zip oraz frontend-before.zip. Poprzedni backend: Heroku v635 / 5b64e583; frontend: 9428c29. Cofniecie: revert wlasnych commitow i ponowne wdrozenie (albo Heroku rollback do poprzedniego sluga). Nie zmieniano kont Google ani uprawnien istniejacego pokoju.
- Testy: pelny backend 2899 PASS / 5 SKIP / 1 timeout testu PDF; osobne powtorzenie calego zestawu PdfSigning 91/91 PASS. Kontrakty frontendu 139 PASS. Build obu repo PASS. Lokalna baza odswiezona na jawna zgode ownera i zamaskowana (4171 wartosci); dowody i zrzuty pozostaja na laptopie w C:/Users/oram/dev/ps-chat-proof/. Live Google: odczyt czlonkostwa zglaszajacej, testowy pokoj i zaproszenie konta systemowego do samego siebie; testowy pokoj usuniety i brak potwierdzony lista.
- Checklist PR: operacje i cofniecie powyzej; nowe ENV, migracje i zmiana bramki: nie dotyczy. Pages i UI nalezy do repo frontendu. Bez instalacji nowych zaleznosci. Potwierdzenie wersji produkcyjnych po wydaniu w logu SB.
- Uzupelnienie tej samej poprawki: test HTTP odtworzyl utrate tablicy z jedna osoba w starym parserze formularzy. Kontrole brzegowe HTTP/kontrolera/helpera 54/54 PASS. Heroku v636 to pierwsza czesc wydania; finalne potwierdzenie wymaga takze uzupelniajacego commita backendu. Nie zmieniano globalnego parsera innych modulow.

## 2026-10-24 - ENVI Podpis 1.3.1: dystrybucja z PS

- Owner zlecil publikacje przez PS, komunikat ladowania mail/PDF, ikone turbiny z piorem bez przyciecia oraz dokumentacje; osobiscie potwierdzil rzeczywisty obieg poczty. Wczesniejszy brak zlecenia publikacji dotyczy historii D3/D4, nie tego wydania.
- Paczka: installer-9kICN3/EnviPodpisSetup.exe, 70697472 B, SHA256 CF599FF0B43475915458E0A983D832B9EBDA499A4849A91FBB129D4A97FC9D4E. Zasob assets/signing/EnviPodpis.exe jest kompletnym instalatorem. Kopia poprzedniego zasobu: %TEMP%/envi-podpis-distribution-proof/distributed-before.exe.
- DB/ENV: bez zmian; odczytowy production migrate verify PASS, repo=92/pending=0/drift=0. Nie wykonywano apply ani baseline. MIN_PROGRAM_VERSION i frontend bez zmian. Push main uruchamia auto-deploy Heroku; wynik publikacji musi byc odczytany osobno.
- Weryfikacja: C# loading 8, unit 25, mail 15, preview 7, Drive 33, OAuth 64 PASS; software PS 2 podpisy RSA PASS; rzeczywiste okno 780x560 obejrzane. Instalator i trasa pobierania: wynik w %TEMP%/envi-podpis-distribution-proof/. Review poprawki: fallback ograniczonego diffu; przed publikacja odczyt finalnego raportu review.txt.
- Rollback: przywrocic poprzedni zasob z kopii i ponownie wdrozyc backend; lokalnie instalator /rollback zachowuje poprzednia wersje. Czynnosci dla uzytkownika i build: desktop/envi-podpis/README.md; instrukcja w wiki SB. Bez nowych zmiennych, migracji, konfiguracji Heroku, Pages i frontend pointera. PR nie tworzono.
- Stan wdrozenia: przygotowanie; potwierdzenie produkcji zostanie dopisane po publikacji. Odbior prawdziwej karty i Dysku pozostaje odrebny; agent nie podpisywal ani nie wysylal rzeczywistej poczty.

## 2026-10-21 - ENVI Podpis D3: instalator do przegladu, bez publikacji

- Aktualizacja po osobnym GO ownera: WGinZh zainstalowany na jego komputerze, osobisty odbior „instalacja zakonczona, bez ostrzezen”. Niezalezny odczyt: aktywna 1.1.0.0, 2390 plikow manifestu zgodnych; poprzednia 1.0.0.0 zachowana, skrot/protokol PS/wpis uninstall zgodne. D3 CLOSED. Dowod lokalny: `%TEMP%/envi-podpis-d3-proof/owner-install-acceptance-2026-10-21.txt`. Brak nowej proby karta lub rzeczywistego zlecenia PS; publikacja nadal bez GO. Ponizsze punkty dokumentuja stan przygotowania przed ta instalacja.
- Tylko lokalny build 1.1.0: `desktop/envi-podpis/bin/installer-WGinZh/EnviPodpisSetup.exe`, SHA256 `700FCDEE1F7E0E1D8ED079FF51CDE0C8FBD551322D2F971E40D7EFD67E23896C`. Aktywna instalacja ownera 1.0.0.0 i `assets/signing/EnviPodpis.exe` pozostaja bez podmiany; backend oraz minimalna wersja PS bez zmian. Nie wykonano deploy/pusha ani migracji.
- Przed publikacja wymagane osobne GO na konkretny build oraz odbior ownera: dwuklik, rzeczywiste SmartScreen/Defender, instalacja i karta zgodnie z planem D6. Nie rozszerzac dystrybucji na instalator SB bez sprawdzenia rzeczywistego srodowiska odbiorcow. Komendy budowania, naprawy i cofniecia: `desktop/envi-podpis/README.md`.
- Weryfikacja: debug/release/setup build PASS; 25 unit, 3 kontrole osadzonej paczki, 31 kontroli instalacji, 64 lokalnego flow, 7 kontroli PS na atrapie PASS. Niezaleznie 2390 plikow SHA256 bez roznic i 9 PDF/10 podpisow CMS PASS. Rzeczywiste okna startu, linku PS i anulowania instalatora obejrzane; hash/wersja/komenda protokolu aktywnej instalacji zgodne przed i po anulowaniu. Dowody lokalne: `%TEMP%/envi-podpis-d3-proof/`.
- Checklist PR z `.github/PULL_REQUEST_TEMPLATE.md`: post-change zaktualizowany; lokalne akcje opisane w README. ENV/`.env.example`, DB/migracje/migration gate, Heroku, frontend pointer i Pages: nie dotyczy. PR nie utworzono. Nie testowano wymuszonego zabicia instalatora/awarii zasilania ani faktycznego opoznionego usuwania aktywnej instalacji; test uninstall dotyczy izolowanych wpisow i skrotu.

## 2026-10-19 - SBZ-1: osobisty klucz agenta pracownika (lokalnie, bez wdrożenia)

- DB: `src/sbAccess/migrations/007_sb_access_agent_key.sql` (SbAccess.AgentKeyHash CHAR(64) UNIQUE, AgentKeySetAt, akcja `SET_AGENT_KEY`) i `src/letters/migrations/005_letter_events_by_agent.sql` (LetterEvents.IsByAgent TINYINT(1) NOT NULL DEFAULT 0). Obie idempotentne, bez zmian danych.
- Wykonane wyłącznie na `localhost/envikons_myEnvi` (NODE_ENV=development, cel sprawdzony przed wykonaniem); post-check `information_schema`: kolumny, indeks UNIQUE i akcja obecne. Produkcja (kylos): wykonane 2026-10-19 21:32 UTC na GO właściciela, runner verify PASS, kopia `pre-sbz1_20261019-2331.sql` (zob. db-migration-memory/production-kylos.md).
- Kolejność wdrożenia: najpierw obie migracje, potem kod. Kod przed migracją 005 wywraca listę pism (nieznana kolumna `IsByAgent` w SELECT) i rejestrację pisma agentem osoby; przed 007 warstwa klucza agenta loguje błąd zapytania i nikogo nie wpuszcza (fail-closed).
- ENV: bez nowych zmiennych. Nowy nagłówek `x-envi-sb-agent-key`, nowa trasa `PUT /sbAccess/me/agentKey` (token urządzenia).
- Rollback: wycofać kod; kolumny mogą zostać (nieużywane). Usunięcie: `ALTER TABLE SbAccess DROP INDEX uq_sbaccess_agentkeyhash, DROP COLUMN AgentKeyHash, DROP COLUMN AgentKeySetAt; ALTER TABLE LetterEvents DROP COLUMN IsByAgent;` (traci znak agenta przy pismach).

## 2026-10-10 - LMF: kolejność wdrożenia kompletu folderów (FIDman 0025 -> kod FIDmana -> PS 014/015 -> kod PS -> dopchnięcie)

- Zakres: wpis zbiorczy dla LMF-1..4 i poprawek z recenzji: `c6bd05a` (numer kompletu `folderSetVersion` w `contract.folders`), `8d406c9` (etykieta powodu `STALE_FOLDER_SET`), `e196e8c` (skrypt `src/scripts/fidmanFoldersBackfill.ts`) oraz pięć punktowych poprawek tej rundy: komplet nie wyprzedza umowy oczekującej na dostawę (`deliverOutboxRow`), `deliverOutboxRow` nie rzuca przy wyczerpanej puli, a połączenie po błędzie `RELEASE_LOCK` jest niszczone, ręczne „Dopchnij synchronizację" wymusza komplet, sprawa bez rodzaju jest pomijana w komplecie. Poprawki nie zmieniają schematu, danych ani ENV.
- Twarda kolejność wdrożenia: (1) migracja FIDmana `0025` (kolumna `ps_folder_set_version`) -> (2) kod FIDmana z obsługą `folderSetVersion` (repo FIDmana, commit `15fbaa3`) -> (3) migracja PS 014 -> (4) migracja PS 015 -> (5) kod PS -> (6) jednorazowe dopchnięcie skryptem `src/scripts/fidmanFoldersBackfill.ts` (domyślnie `--dry-run`; `--apply` tylko odkłada wpisy do kolejki, dostarcza je drainer; zdalna baza wymaga jawnego `--prod`).
- Zła kolejność: kod PS przed kodem FIDmana — FIDman odrzuca komplet (schemat ścisły, HTTP 400), wpisy `contract.folders` po wyczerpaniu prób zostają martwe (`FAILED`), a ożywia je dopiero skrypt dopchnięcia, ręczne „Dopchnij synchronizację" albo kolejna zmiana na umowie. Kod FIDmana przed migracją `0025` — błąd serwera na każdy komplet umowy istniejącej w FIDmanie (umowa nieznana FIDmanowi dostaje zwykłe pominięcie). Sam FIDman jako pierwszy (kroki 1-2) — bezpieczne, PS jeszcze nie wysyła kompletów. Kod PS przed migracjami 014/015 — **błąd cichy, nie głośny**: przy pustym `sql_mode` (zob. komentarz w migracji 010 i wpis o 014 niżej) zapis użytkownika przechodzi, a wpis kolejki powstaje z pustym rodzajem; porównanie z poprzednim kompletem go nie widzi, więc takie wpisy mnożą się przy każdym zapisie umowy, sprawy albo kamienia, kończą martwe i po późniejszej migracji nadal mają pusty rodzaj (do ręcznego usunięcia). W trybie ścisłym ten sam zapis cofnąłby transakcję użytkownika. Trybu SQL produkcji w tej rundzie nie odczytywano.
- Warunek kroku 2: commit FIDmana `15fbaa3` istnieje tylko lokalnie (stan 2026-10-10, brak na gałęziach zdalnych) — najpierw wypchnięcie i wdrożenie FIDmana za zgodą właściciela.
- Rollback: najpierw wycofać kod PS tworzący `contract.folders`, dopiero potem ewentualnie migracje (zob. wpis LMF-1/2 niżej); FIDman z `0025` i obsługą `folderSetVersion` może zostać.
- Checklist PR z `.github/PULL_REQUEST_TEMPLATE.md`: wpływ DB i kolejność wdrożenia opisane. Nowe ENV, Heroku, zmiana migration gate, frontend i Pages/build: nie dotyczy. Niczego nie wdrażano ani nie uruchamiano na bazach; PR nie utworzono (Git tylko do odczytu).
- Weryfikacja: TypeScript 0 błędów; pełny `npx jest`: 192 zestawy i 2342 testy PASS, 2 zestawy i 5 testów pominiętych (nowe testy poprawek: komplet wstrzymany przy umowie oczekującej, komplet po wcześniejszym SENT i po wyczerpanych próbach, pula wyczerpana, `RELEASE_LOCK`, wymuszenie przy dopchnięciu, sprawa bez rodzaju). Testy działają na atrapie SQL; warunek wstrzymania sprawdzono dodatkowo próbą na lokalnym MariaDB 10.6 i lokalnym FIDmanie (umowa oczekująca: komplet nietknięty; umowa martwa albo z wcześniejszym SENT: komplet wychodzi).

## 2026-10-10 - LMF-3: kolejność blokad umów przed kamieniami i sprawami

- Zakres: korekta kolejności blokad w transakcjach wyzwalaczy folderów; bez zmian schematu, danych, ENV i decyzji D-LMF. Trasy bez wspólnej transakcji (`MilestonesController.editFolder`, `.delete`) zachowują dotychczasowy zapis i osobną transakcję kolejki.
- Lokalne akcje: wyłącznie TypeScript i Jest na atrapach; połączenia sieciowe i uruchamianie serwerów zablokowane podczas testów.
- Wdrożenie poza zakresem sesji; wcześniejsze wymaganie migracji 014 -> 015 pozostaje aktualne. Nie uruchamiano migracji, migration gate ani aplikacji. Rollback: wycofanie tej poprawki przywraca ryzyko zakleszczenia zwykłych zapisów.
- Checklist PR z `.github/PULL_REQUEST_TEMPLATE.md`: wpływ DB i lokalna weryfikacja opisane; nowe ENV, Heroku, migracje, zmiana migration gate, frontend i Pages/build: nie dotyczy. PR nie utworzono (Git tylko do odczytu).
- Weryfikacja: TypeScript 0 błędów; wyzwalacze 59/59 PASS (16 nowych przypadków). Pełny Jest poza piaskownicą wykonawcy (dyspozytor, 2026-10-10): 191 zestawów PASS + 2 pominięte, 2300 testów PASS + 5 pominiętych, 0 FAIL. W piaskownicy wykonawcy dwa zestawy HTTP licencji (`SoftwareLicenses.test.ts`, `SoftwareLicenseReveal.test.ts`) padały, bo nie mogły otworzyć portu — to ograniczenie piaskownicy, nie kodu. Ograniczony przegląd końcowego diffu APPROVE (fallback, 1 przebieg, brak uwag). Node 24.19.0 poza zakresem repo; narzędzia uruchomione przez Yarn z `--ignore-engines`, z istniejących zależności głównego repo.

## 2026-10-10 - LMF-1/2: pliki migracji i migawka folderów FIDmana

- Zakres: migracja `src/contracts/migrations/015_add_contract_folders_kind_to_fidman_sync_outbox.sql` + `_down` oraz builder/kolejkowanie; bez wyzwalaczy LMF-3, dostawy i wdrożenia. Git wyłącznie odczytywany; bez zapisów do baz.
- Odczyt `SHOW COLUMNS FROM FidmanSyncOutbox LIKE 'Kind'` na `localhost/envikons_myEnvi`: `contract.upsert`, `entity.upsert`, `project.upsert`, `user.upsert`. Lokalna baza nie ma jeszcze wartości z 014; 015 zachowuje również `contract.personnel`, dodawaną przez 014.
- Kolejność dla dyspozytora: zastosować 014, potem 015 przed uruchomieniem kodu tworzącego `contract.folders`. Migracji ani próbnego INSERT/rollback nie wykonano w tej sesji. Globalny migration gate nie był uruchamiany.
- Rollback: najpierw wycofać kod tworzący nowy rodzaj, zarchiwizować i usunąć wpisy `contract.folders`, dopiero potem uruchomić `_down`; nie zawężać ENUM przy istniejących wpisach tego rodzaju. Te kroki nie były wykonywane.
- Checklist PR z `.github/PULL_REQUEST_TEMPLATE.md`: dokumentacja DB i lokalne akcje opisane; pliki migracji i kolejność wskazane. ENV/`.env.example`, Heroku, zmiana migration gate, frontend pointer i Pages/build klienta: nie dotyczy. PR nie utworzono (Git tylko do odczytu).
- Weryfikacja: `yarn --ignore-engines tsc --noEmit` PASS; `yarn --ignore-engines test --runInBand`: 190 zestawów PASS + 2 pominięte, 2241 testów PASS + 5 pominiętych (17 nowych testów). Node 24.19.0 przekracza deklarowany limit repo; użyto --ignore-engines. Próbka ładunku ręcznie sprawdzona przeciw schematowi FIDmana, warunki utrwalone w teście. Ograniczony przegląd diffu APPROVE (fallback, 1 przebieg, brak uwag); `git diff --check` PASS.



## 2026-10-11 - SPR-P: dane dofinansowania projektu PS -> FIDman (bez wdrożenia)

- DB: `src/projects/migrations/001_add_project_funding_fields.sql` dodaje nullable `VARCHAR(50)` do `Projects`: `FundingAgreementNumber`, `Program`; bez DEFAULT i backfillu. Runner wykrywa katalog automatycznie. Poleceń DB nie uruchamiano.
- Przed wdrożeniem: backup, jawny wybór środowiska, przegląd wszystkich pending w `yarn migrate:list`, potem `yarn migrate:apply` i `yarn migrate:verify`. Apply uruchamia wszystkie zaległe migracje. Przykład lokalny w PowerShell: `$env:NODE_ENV='development'; yarn migrate:apply`. Migracja musi poprzedzić kod (SELECT czyta nowe kolumny).
- API: opcjonalne `fundingAgreementNumber` i `program`, string/null; trim, maks. 50 znaków; puste -> NULL, brak klucza w PUT -> zachowanie kolumny. Formularz w `ENVI.ProjectSite` wymaga osobnej zmiany; stare formularze pozostają zgodne.
- Sync: nowe ładunki umowy odczytują projekt przez zapisane powiązanie Contracts -> Projects na połączeniu transakcji. Ręczny retry zachowuje migawkę umowy, odświeża i zapisuje projekt w ponawianym Payload. Automatyczny drain nadal wysyła zapisane migawki. Puste nowe pola są pomijane: FIDman zachowuje własne wartości, więc wyczyszczenie w PS nie czyści FIDmana.
- ENV/zależności: bez zmian. Rollback: wycofać kod, pozostawić nullable kolumny (usunięcie traci wprowadzone dane). Bez commita/pusha; weryfikacja tylko typecheck i testy bez bazy, wyniki na stdout.

## 2026-10-10 - Podpis kwalifikowany dokumentow umowy ENVI (SIG-6, przygotowane, bez wdrozenia)

- Scope: zrodlo "kontrakt" obok pisma i oferty w `SigningJobsController` (kontrakt ENVI -> folder sprawy typu z `Setup.ContractDocuments.caseTypeIds`, nigdy po nazwie; brak folderu albo kilka roznych folderow = odmowa); nowe trasy sesyjne `GET /contract/:id/signableFiles`, `GET /contract/:id/signableFile/:gdFileId/graphicPlace`, `GET /contract/:id/signableFile/:gdFileId/page/:page`, `POST /contract/:id/signedPdf`, `GET /contract/:id/signatures`; `POST /signingJob` przyjmuje `contractId`. **Zmiana dostepu dla wszystkich tras sesyjnych podpisu (takze pism na produkcji):** podpisuja tylko ADMIN, ENVI_MANAGER, ENVI_EMPLOYEE; ENVI_COOPERATOR i EXTERNAL_USER dostaja 403 (wczesniej przechodzily). Plik, ktory ma juz podpis, dostaje odmowe przy pytaniu o miejsce grafiki (oferta i umowa). Kopie `<nazwa>_pdp_<data>.pdf` nie sa juz proponowane do podpisu (pismo, oferta, umowa).
- ENV: brak nowych zmiennych (korzysta z istniejacego `CONTRACT_DOCUMENT_CASE_TYPE_IDS`, domyslnie `85,75`).
- DB: migracja `src/signing/migrations/005_signing_contract_source.sql` (+ `_down`): `SigningJobs.ContractId` (FK, CHECK "dokladnie jedno z trzech zrodel" zastepuje wersje z 004), `DocumentSignatures.ContractId` (FK). Idempotentna; `_down` jednorazowy. Zastosowana **tylko lokalnie** (`localhost/envikons_local`; sprawdzone: cofniecie, ponowne nalozenie dwa razy, ograniczenia, liczniki wierszy bez zmian). Produkcja: razem z 004, bramki G-SIG-2/G-SIG-3 (zgoda wlasciciela), kolejnosc **backup -> `migrate:list` (oczekiwane dokladnie 2 zalegle: 004 i 005) -> apply -> verify -> push backendu -> sprawdzenie wydania -> push frontendu**. Stary kod dziala na nowym schemacie; **nowy kod bez 005 NIE dziala takze dla pism i ofert** (kazde zlecenie i lista podpisow czyta `ContractId`).
- Verification: `tsc --noEmit` 0; `jest src/signing src/setup/Sessions` 600; lokalnie na kopii produkcji i prawdziwym Dysku (tylko odczyt): listy plikow czterech umow ENVI, automatyczne miejsce pod naglowkiem "Wykonawca", wskazanie miejsca na skanie, odmowa dla kontraktu bez folderu.
- Rollback: wycofac kod (frontend, potem backend), dopiero potem `005_signing_contract_source_down.sql` - kasuje zlecenia i wpisy rejestru podpisow dokumentow umow (pliki na Dysku zostaja), najpierw kopia wierszy z `ContractId IS NOT NULL`.

## 2026-10-10 - Podpis kwalifikowany plikow oferty zewnetrznej (SIG-7, przygotowane, bez wdrozenia)

- Scope: zrodlo "oferta" obok pisma w `SigningJobsController` (oferta zewnetrzna -> folder sprawy typu 100 -> podfolder "Oferta"); nowe trasy sesyjne `GET /offer/:id/signableFiles`, `GET /offer/:id/signableFile/:gdFileId/graphicPlace`, `GET /offer/:id/signableFile/:gdFileId/page/:page` (PNG strony), `POST /offer/:id/signedPdf`, `GET /offer/:id/signatures`; `POST /signingJob` przyjmuje `offerId` zamiast `letterId` i opcjonalne `placement` pliku. Role zakresowe nie maja tych tras (default deny w `projectScopedPolicy` + odmowa w kontrolerze). Trasy i zachowanie pism bez zmian.
- ENV: brak nowych zmiennych. Nowa zaleznosc bezposrednia `@napi-rs/canvas` 0.1.80 (modul natywny, dotad opcjonalna zaleznosc pdfjs-dist; wersja i `yarn.lock` bez zmian) - **nie byl jeszcze uruchomiony na Heroku**: po deployu sprawdzic obraz strony (`.../page/1`).
- DB: migracja `src/signing/migrations/004_signing_offer_source.sql` (+ `_down`): `SigningJobs.LetterId` dopuszcza NULL, nowe `SigningJobs.OfferId` (FK, CHECK "dokladnie jedno zrodlo"), `SigningJobFiles.Graphic*`, `DocumentSignatures.OfferId` (FK) i wartosc `OFFER_DOCUMENT` w `SourceType`. Idempotentna. Zastosowana **tylko lokalnie** (`localhost/envikons_local`, `migrate apply`; sprawdzone: cofniecie `_down`, ponowne nalozenie dwa razy, ograniczenia). Produkcja: bramka G-SIG-3 (zgoda wlasciciela), kolejnosc **backup -> `migrate:list` (oczekiwana dokladnie 1 zalegla: 004) -> apply -> verify -> push backendu -> push frontendu**. Stary kod dziala na nowym schemacie (zawsze wpisuje `LetterId`), nowy kod bez migracji NIE dziala (pyta o `OfferId`).
- Verification: `tsc --noEmit` 0; `jest src/signing src/setup/Sessions` 504; lokalnie na kopii produkcji: lista plikow prawdziwej oferty, wykrycie miejsca podpisu, obraz strony, odmowy (oferta wlasna, brak podfolderu, plik spoza folderu).
- Rollback: wycofac kod (frontend, potem backend), dopiero potem `004_signing_offer_source_down.sql` - kasuje zlecenia i wpisy rejestru podpisow ofert (pliki na Dysku zostaja), najpierw kopia wierszy z `OfferId IS NOT NULL`.

## 2026-10-09 - Podpis kwalifikowany pism z PS: zlecenia podpisu (SIG-2, przygotowane, bez wdrozenia)

- Scope: tabele `SigningJobs`, `PersonSigningCertificates`, `SigningJobFiles`, `DocumentSignatures`; trasy sesyjne (`GET /letter/:id/signableFiles`, `POST /signingJob`, `GET /signingJob/:id`, `GET /signingJob/:id/file/:index/preview`, `POST /signingJob/:id/cancel`, `POST /letter/:id/signedPdf`) i **cztery trasy programu "ENVI Podpis" bez sesji** (`GET /signing/jobs/:token`, `POST .../certificate|signatures|cancel`) - wyjatek w `requireSession`, jedynym poswiadczeniem jest jednorazowy token (w bazie tylko SHA-256). Role zakresowe (CONTRACT_WORKER, CLIENT) nie maja tych tras (default deny w `projectScopedPolicy`).
- ENV: brak nowych zmiennych. Dysk Google: wspolny `REFRESH_TOKEN` serwera (jak eksport pisma do PDF). Lista zaufanych CA to stala w kodzie (`src/signing/jobs/QualifiedCaAllowlist.ts`).
- DB: migracje `src/signing/migrations/001_create_signing_jobs.sql`, `002_create_signing_job_files.sql`, `003_create_document_signatures.sql` (+ `_down`). Kolejnosc wazna (FK). Zastosowane **tylko lokalnie** (`localhost/envikons_myEnvi`, recznie, z wpisem w lokalnym `SchemaMigrations`; pozostale zalegle migracje lokalne nietkniete). Produkcja: bramka G-SIG-1 (zgoda wlasciciela), backup -> `migrate:list` -> apply -> odczyt PRZED pushem kodu.
- Ograniczenia v1: odwolania certyfikatow (CRL/OCSP) nie sa sprawdzane; limit 10 MB na plik (PDF jest trzymany w bazie miedzy krokami); tylko certyfikaty RSA.
- Verification: `tsc --noEmit` 0; jest `src/signing/jobs` + `requireSession` + `projectScopedPolicy`; proba na prawdziwej lokalnej bazie (zlecenie od zalozenia do podpisanych plikow z atrapa Dysku, potem posprzatane).
- Rollback: wycofac kod; `_down` w kolejnosci 003, 002, 001 (kasuje slad audytowy - najpierw kopia). Trasy programu bez kodu zwroca 404/401, nic poza podpisywaniem sie nie psuje.

## 2026-10-05 — WNM-2, personel kontraktu PS → FIDman (przygotowane, bez wdrożenia)

- Runda poprawek: konwersja kopii roli projektu pozostawia jeden edytowany wiersz na umowie, usuwa pozostałe i odświeża stare oraz nową umowę. Personel zawiera opcjonalny `loginEmail` z `PersonAccounts.SystemEmail` dla `IsActive = 1`; kontaktowy `email` bez zmian. Przed wdrożeniem uzgodnić obsługę `loginEmail` po stronie FIDmana.
- Backfill wypisuje cel DB; poza `localhost`/`127.0.0.1` wymaga jawnego `--prod` zarówno dla dry-run, jak i apply. W tej rundzie skryptu nie uruchamiano.

- Bramka G-WNM-2 pozostaje otwarta: migracja i wdrożenie produkcyjne wymagają zgody właściciela. W sesji nie wykonywano operacji DB, backfillu ani wdrożenia; bez zmian env i zależności.
- Przed wdrożeniem: backup wskazanej bazy; `yarn migrate:list`; sprawdzić oczekiwany zestaw pending; `yarn migrate:apply`; `yarn migrate:verify`. Nowy plik: `src/contracts/migrations/014_add_contract_personnel_kind_to_fidman_sync_outbox.sql`. Migracja musi poprzedzić kod; nieznany ENUM przy pustym sql_mode może zapisać pusty rodzaj pusha. Wynik verify na bazie: NIE URUCHAMIANO.
- Po migracji, w jawnie wybranym środowisku: `yarn ts-node src/scripts/fidmanPersonnelBackfill.ts --dry-run`, ocena liczb, następnie `--apply`. Skrypt tylko kolejkuje; dostawa przez istniejący drain. Pusta lista personelu czyści listę w FIDmanie, dlatego przed apply sprawdzić również umowy bez poprawnych adresów e-mail.
- Rollback: wycofać kod; pozostawić rozszerzony ENUM i kolejkę do oceny. Bez migracji down (wzorcowa 010 dla user.upsert również jej nie ma); zawężenie ENUM z zapisanymi wierszami personelu byłoby utratą danych.
- Dowody build/test, przegląd, checklist PR i handoff: `tmp/dev-runtime/wnm2-ps-report.md`. Frontend bez zmian; istniejące config vars synchronizacji bez zmian.


## 2026-10-04 - Pokoje Google Chat dla kontraktów ENVI (CHT)

- Scope: tabela `ChatSpaces` i `Contracts.ChatSpaceId`; trasy `GET /chatSpaces?projectOurId=`, `GET /contract/:id/chatSpaces`, `POST|PUT|DELETE /contract/:id/chatSpace`; pole `_chatSpaceSelection` w `POST /contractReact` (obsługa po zapisie umowy, błąd Chatu nie psuje umowy). Zwykły zapis umowy nie pisze `ChatSpaceId` (tylko trasy pokojów). Skrypty: `src/scripts/chatSmoke.ts` (próba), `src/scripts/chatLinkExistingSpaces.ts` (jednorazowe podpięcie istniejących pokojów, `--dry-run`/`--apply`/`--undo`, zapis poza localhost tylko z `--prod`).
- ENV: nowe `CHAT_CLIENT_ID`, `CHAT_CLIENT_SECRET`, `CHAT_REFRESH_TOKEN` (OAuth konta system@envi.com.pl, klient "PS ENVI serwer - Chat" w projekcie Google Cloud `envi-agent`; osobne od `GOOGLE_*`). Heroku `erp-envi`: do wpisania przed pushem. Brak zmiennych = trasy pokojów zwracają błąd, reszta PS działa.
- DB: migracja `src/contracts/migrations/013_create_chat_spaces.sql` (+ `_down`). Produkcja: dry-run -> backup -> apply -> odczyt PRZED pushem kodu (kod czyta `ChatSpaceId`). Lokalnie 013 zastosowana ręcznie na `envikons_myEnvi` i `envikons_local` (runner: dryf sumy `entities/002`, Node 24.19 poza engines), więc w lokalnym `SchemaMigrations` brak wpisu 013.
- Po migracji i deployu: `chatLinkExistingSpaces.ts --dry-run`, potem `--apply --prod` (backup przed) - oczekiwane 15 pokojów / 20 umów.
- Verification: `tsc --noEmit` 0; jest chatSpaces + ContractsRouters + ContractRepository* 8 zestawów / 73 testy PASS; próby na żywym Google (założenie i skasowanie pokoju testowego) i lokalnej bazie.
- Rollback: wycofać kod; `chatLinkExistingSpaces.ts --undo --prod`; migracja `_down` kasuje podpięcia (kopia przed).

## 2026-10-01 - SB installer 0.14.13

- Scope: refresh only the SB installer asset `assets/sb-installer/ENVI-SB-instalator.cmd` (and `ZRODLO.md`) from `envi-konsulting/ENVI.SB.Rdzen` commit `37796d8`; no backend or frontend behavior change beyond the downloaded installer. Installer behavior (B6): Polish guidance when GitHub or Drive access is missing, opens the right page and waits (Enter = recheck, S = skip, max 3 tries), GitHub login with the code on the clipboard, opens the SB page in PS once with `githubLogin`. `README-onboarding.md` in the payload rewritten for the new path (one Google account, access granted by the manager in PS). The sync engine package is unchanged (same sha256 as 0.14.12); the core delivery channel (shared Drive) is published separately by the release script.
- DB/env/migrations: none. No config vars, dependency install, frontend pointer or database action required.
- Verification: installer package Jest suite (`src/sbInstaller`) PASS; rdzen suite `bootstrap/test-bootstrap-units.ps1` 21/21 on Windows PowerShell 5.1 and pwsh 7 without `SB_PS_REPO` (check 5 = this copy equals the source, green); check 8 (copy on the shared Drive) is green only after the Drive publication by `release/build-core-package.ps1`. Real run of the installer on a clean profile is B7 (live test), not part of this commit.
- Delivery gate: push only after the Drive release (VERSION.md bump + `build-core-package.ps1`) so that the Drive copy and this copy carry the same version; verify the real distributed ZIP from `/sbInstaller/paczka` after deploy (first line of the .cmd: version 0.14.13).
- Rollback: revert only this delivery commit (restores the 0.14.12 installer asset), without resetting shared history. Do not downgrade newer installations silently.

## 2026-10-01 - Znacznik "zarządza dostępem do SB" w panelu personelu (B5, serwer)

- Scope: `CanManageSbAccess` w odczycie i zapisie panelu `/admin/staffMembers` (`PUT /admin/staffMember/:personId`) i w historii zmian flag (`STAFF_FLAGS`). Pole w zapisie jest opcjonalne: brak pola (stary klient) zachowuje zapisaną wartość i nie tworzy zdarzenia; wartość nielogiczna daje 400.
- ENV/DB: bez zmian, bez migracji (kolumna z `src/staff/migrations/002_add_can_manage_sb_access.sql`, wymaga migracji B2 na produkcji przed wypchnięciem). Znacznik na produkcji: właściciel i Michał (decyzja właściciela 2026-10-01) - nadać przez panel albo SQL po wdrożeniu.
- Verification: `tsc --noEmit` 0; `src/Admin/StaffMembers src/staff src/sbAccess` 11 zestawów / 193 testy PASS; pełna suita 179 zestawów / 1971 testów PASS, 5 pominiętych; obieg lokalny na `envikons_local`: PUT true -> odczyt true, PUT bez pola -> true zostaje, PUT "tak" -> 400, PUT false -> false.
- Rollback: wycofać kod; kolumna i wartości zostają.

## 2026-10-01 - Strona i instalator SB tylko dla zaproszonych (B4)

- Scope: bramka na wszystkie `/sbInstaller/*` (w tym `paczka`): wpis rejestru SB w stanie INVITED albo ACTIVE (czytany z bazy przy każdym żądaniu) i aktywne konto; nikt inny, także ADMIN bez wpisu, zablokowany i odebrany. `GET /sbAccess/access` zwraca teraz `{ canManage, canSeeSb, sb }` (stan własnego dostępu, bez identyfikatorów zaproszenia i uprawnienia Dysku).
- ENV/DB: bez zmian, bez migracji. Wdrożenie razem z B3 (kolejność bez zmian); klient (`ENVI.ProjectSite`) po serwerze.
- UWAGA: od wdrożenia pobieranie `paczka` wymaga wpisu w rejestrze - bez wpisu rejestru nikt nie pobierze instalatora (także właściciel i Michał, jeśli migracja startowa B2 ich nie wstawi). Sprawdzić odczytem `GET /sbAccess/entries` PRZED pushem klienta.
- Verification: `tsc --noEmit` 0; pełna suita 179 zestawów / 1958 testów PASS, 5 pominiętych; smoke lokalny na `envikons_local`: bez wpisu, zablokowany, odebrany -> 403 na `paczka`; zaproszony i aktywny -> 200; bez sesji 401.
- Rollback: wycofać kod; rejestr bez zmian.

## 2026-09-30 - Dostęp do Second Brain: trasy /sbAccess (GitHub + Dysk SB.ENVI)

- Scope: trasy `/sbAccess/*` (lista, kandydaci, historia, zaproś, zablokuj, odblokuj, odbierz, przypisanie konta GitHub przez kierownika i "moje konto", członkowie organizacji bez przypisania), bramka ADMIN/ENVI_MANAGER + znacznik `CanManageSbAccess`. Bez UI (B4/B5). Zapisy zewnętrzne: zaproszenia i członkostwa w organizacji GitHub `envi-konsulting`, uprawnienie "reader" na dysku współdzielonym SB.ENVI (`0AH3vXVwNH5M-Uk9PVA`) kontem serwerowego `REFRESH_TOKEN`.
- ENV: nowa `SB_GITHUB_INVITE_TOKEN` (`.env.example`). Token fine-grained: tylko organizacja `envi-konsulting`, "Members: read and write". Pusta = 503 "funkcja nieskonfigurowana" przed jakimkolwiek wywołaniem zewnętrznym i bez zapisu. Heroku `erp-envi`: wpisuje właściciel.
- DB: bez nowych migracji; wymaga migracji z wpisu niżej (staff/002, sbAccess/001-002) na produkcji PRZED wypchnięciem kodu (release robi `migrate verify`).
- Kolejność wdrożenia: migracje B2 na produkcji -> token w Heroku -> push. Bez tokenu moduł działa tylko do odczytu rejestru.
- Po wdrożeniu (bez skutków ubocznych): `GET /sbAccess/entries` zwraca właściciela i Michała; `GET /sbAccess/githubMembers/unlinked` działa tokenem produkcyjnym (odczyt); znacznik `CanManageSbAccess` komuś nadać (dziś nikt go nie ma - bez niego nawet ADMIN dostaje 403).
- Verification: `tsc --noEmit` 0; jest `src/sbAccess` 6 zestawów / 104 testy PASS; pełna suita 178 zestawów / 1913 testów PASS (GitHub = atrapa `fetch`, Dysk = atrapa `googleapis`, baza w pamięci); smoke lokalny na `envikons_local` bez tokenu (403 bez znacznika, 200 ze znacznikiem, zaproszenie 503, zero wierszy w rejestrze).
- Poprawki po przeglądzie (2026-10-01): uprawnienie zarządzania z roli w bazie (nie z sesji); limity czasu wywołań GitHub (15 s) i Dysku (20 s); 404 Dysku liczone jako "uprawnienia już nie ma" tylko przy "Permission not found" (404 całego dysku = błąd, numer zostaje). Testy: `src/sbAccess` 6 zestawów / 115 testów, pełna suita 178 zestawów / 1924 testy PASS.
- Rollback: wycofać kod; stan i historia zostają. Nadane zaproszenia/uprawnienia zdjąć ręcznie wg historii (`SbAccessEvents`).
- PR operational checklist: env + checklist wykonane; SQL N/A; frontend w B4/B5; bez wdrożenia.

## 2026-09-30 - Rejestr dostępu do Second Brain (warstwa danych)

- Scope: migracje, repozytoria stanu i historii, kontroler transakcji oraz testy Jest. Bez tras HTTP, integracji GitHub/Dysk i zmian panelu personelu.
- DB: `src/staff/migrations/002_add_can_manage_sb_access.sql`, `src/sbAccess/migrations/001_create_sb_access.sql`, `src/sbAccess/migrations/002_seed_initial_sb_access.sql`. Status: **local (`localhost/envikons_local`) applied 2026-09-30, `migrate verify` passed**; produkcja: NIEWYKONANE (w B3, przed wypchnieciem na Heroku, bo release robi `migrate verify`). Lokalna kopia ma zamaskowane adresy, wiec wpis startowy nikogo tam nie wstawia; proba w wycofanej transakcji z podstawionymi adresami: 2 wpisy ACTIVE + 2 zdarzenia SEED, ponowne uruchomienie bez duplikatow.
- Kolejność: istniejące migracje Persons/PersonAccounts i StaffMembers oraz `src/siteVisits/migrations/001_create_site_visits.sql` (kolumna CanLogSiteVisits), potem staff/002 -> sbAccess/001 -> sbAccess/002, przed użyciem nowego modułu. Runner wykonuje pliki z multipleStatements; identyfikatorem jest pełna ścieżka migracji. Orkiestrator wykona zwykłe apply/verify i sprawdzi pominięte konta lub konflikty loginów; tutaj migration gate nie był uruchamiany.
- ENV/deploy: brak nowych zmiennych, `.env.example` bez zmian; nic nie wdrożono. Nowa flaga domyślnie 0, bez nadawania jej komukolwiek. Upsert panelu administratora aktualizuje tylko wymienione kolumny i zachowuje CanManageSbAccess.
- Verification: Node 22.17.0; `yarn tsc --noEmit` PASS; `yarn jest src/sbAccess src/staff` 34 testy / 5 zestawów PASS; `yarn jest src/Admin/StaffMembers src/persons/accountEvents` 46 testów / 5 zestawów PASS. `yarn check:cycles` FAIL: 8 wcześniej opisanych cykli w ScrumSheet/persons/contracts, żaden w nowym module. SQL sprawdzony statycznie; rollback testowany prawdziwym ToolsDb.transaction z atrapą połączenia. Nie deklaruje się wykonania SQL na MariaDB.
- Rollback: wycofać kod, pozostawić stan i historię; nie usuwać tabel z zapisanymi zdarzeniami. Flaga bez UI będzie używana dopiero w osobnym checkpointcie.
- PR operational checklist: aktualizacja checklisty DB i instrukcja migracji wykonane; env, Heroku, frontend/Pages i zmiana migration gate N/A. PR nie tworzono; szablon PR pozostaje bez zmian. Bez operacji git.

## 2026-09-22 - SB installer 0.14.5

- Scope: refresh only the SB installer assets from the reviewed ENVI.SB.Rdzen candidate; no backend or frontend behavior change beyond the downloaded installer. Core delivery remains the existing shared Drive channel.
- DB/env/migrations: none. No config vars, dependency install, frontend pointer or database action required.
- Verification: Yarn build PASS with portable Node 22.17.0 (system Node 24.19.0 is outside this repo's declared range); installer package Jest suite 3/3 PASS; SB gates and independent review recorded in the existing SB installer progress/activity-log.
- Delivery gate: publish only after complete SB regression and fresh upstream/hash verification. Verify the real distributed copies and package after publication; a staging result is not a production smoke result.
- Rollback: revert only this delivery commit and restore the backed-up installer assets, without resetting shared history. Backup: C:/Users/oram/.envi/release-backups/sb-rdzen-0.14.5-20260922-go-01/rollback-map.json. Do not downgrade newer installations silently.
- PR operational checklist: deployment documented; env, SQL, migration gate and frontend/Pages items N/A. Existing Node requirement respected without bypass.

## 2026-09-14 - Privacy acknowledgement (ACK-1)

- DB/deploy: migration `src/persons/migrations/010_create_privacy_acknowledgements.sql` is additive; apply and verify BEFORE backend, then deploy matching frontend. No new environment variables.
- Release gate: SYSTEM notice is a reviewable draft; obtain owner review of the actual text in `src/persons/privacy/PrivacyNotice.ts` before production. PUBLIC_PROFILE retains approved wording.
- Metadata cleanup (2026-09-15): removed requiresReleaseReview from API/snapshots; both scopes use revision 2 with material version 2026-09-14 unchanged. Retain revision 1 snapshots and acknowledgements; no data migration or repeat acknowledgement needed. Release review remains in this checklist.
- Admin status (2026-09-15): GET /admin/staffMember/:personId/privacy returns SYSTEM confirmation status and timestamp for the personnel edit panel, under existing ADMIN/ENVI_MANAGER access. Deploy backend before corresponding frontend; uses existing migration010 tables, no additional migration or env change.
- Local verification: dispatcher applied migration to existing local copy only; production refresh source unavailable. No production migration or release performed.
- Before release: run normal migration ledger verify and coordinated backend/frontend checks (fresh account, returning account, material revision, scoped role, verified public form, headless integration). Do not deploy backend alone: old frontend cannot clear the gate.
- Verification: initial privacy/auth/public suites 19 passed; final privacy route regression suites 9 passed; frontend focused tests 9 passed; both typechecks passed. Independent bounded review APPROVE. Final real local API 9 checks and browser 9 checks passed (synthetic data; email delivery stub only); desktop/mobile inspected; both diff checks passed. PR checklist: DB/deploy action documented; env N/A; frontend counterpart required; Heroku does not auto-apply migration.
- Rollback: revert matching application release, retain acknowledgement/snapshot evidence tables; do not delete evidence as part of rollback.

## 2026-09-15 - Invoice series

- DB/deploy: apply additive migration src/invoices/migrations/011_create_invoice_series_requests.sql before backend, then deploy matching frontend. Verify Invoices, InvoiceItems, InvoiceThirdParties and InvoiceSeriesRequests all use InnoDB before enabling the feature; atomic rollback requires transactional tables.
- ENV: no changes. No production deployment or migration performed as part of implementation.
- Local DB: migration 011 applied and verified on 2026-09-15, development, 127.0.0.1/envi_16_06; existing invoice tables verified as InnoDB. Scope was 011 only, not a global migration run.
- Verification: 36 backend unit tests, 2 opt-in real InnoDB tests (49 copies, concurrent replay, reconnect, injected insert failure), 10 frontend tests; both repository typechecks passed. Database integration uses a disposable schema cloned from local tables and stubs external services and financial validators.
- UI: running local app with existing local test invoice; 50-row preview, manual anchor and month-end return checked. 1280/1920/390 px DOM checks showed no modal overflow; mobile table scrolls horizontally. No invoice was created through the browser. This used the existing local snapshot, not a fresh production refresh.
- Review: bounded fallback diff review (native /review unavailable), APPROVE after fixes; no remaining blocking findings. PR checklist: DB/deploy documented; env N/A; apply migration before backend, frontend build/deploy belongs to ENVI.ProjectSite.
- Retain InvoiceSeriesRequests on rollback: deleting receipts would allow retries to create duplicates.
- Release checks: repeat a request ID, inject an item insert failure, verify no partial invoices or third parties remain, and check the 31 January schedule and a manually chosen first date.

## How to use

1. Update the canonical document that owns the change:
    - `documentation/team/operations/db-changes.md`
    - `documentation/team/onboarding/environment.md`
    - `documentation/team/operations/deployment-heroku.md`
    - relevant runbook or `documentation/team/operations/<feature>/`
2. Add a short entry here when DB/env/deploy is affected.
3. Keep detailed evidence, long command logs, and environment-specific troubleshooting outside this file unless they are required for rollout safety.

## Maintenance Rules

- Keep only active or recent entries in this file.
- Archive older entries to `documentation/team/operations/post-change-checklist-archive/<year>-Q<quarter>.md`.
- Archive when any of the following is true:
    - more than 20 entries are in the active file,
    - an entry is older than 90 days,
    - the file grows beyond roughly 500 lines.
- New entries must use the current compact template.
- Agents should read this file first and open archive files only when older context is needed.

## Template

Copy the block below for each new change:

```md
## YYYY-MM-DD - <short-title>

### Scope

- <what changed>

### Impact

- DB: <none | short impact summary>
- ENV: <none | short impact summary>
- Deploy: <none | short impact summary>

### Required Actions

- <what must happen before/after rollout>

### Verification

- <short verification summary>

### Rollback

- <short rollback summary>

### Links

- <optional runbook / feature doc / migration path>
```

## Active Entries

## 2026-09-10 - REGON/KRS clearing on entity edit (REG-1)

### Scope

- `PUT /entity/:id` with an empty `regon` or `krs` now clears the column (NULL). Same defect the GPO pack fixed
  for `taxNumber`: the Entity constructor skips a field it has nothing to fill, and the UPDATE is built from the
  fields present on the object, so an empty form field meant "leave alone", not "clear".
- The single-field NIP helper is gone: one rule now covers all three numbers (taxNumber, regon, krs).
- Frontend untouched - the entity modal already submits a cleared field as an empty value.

### Impact

- DB: none (no migration, no schema change; per-record data change only when a user clears a number).
- ENV: none.
- Deploy: backend `d07e616` -> Heroku **v578** (`succeeded`, current). Frontend not deployed - nothing changed
  there. Owner gave GO 2026-09-10.

### Required Actions

- None. REGON and KRS are not part of the FIDman entity payload (verified by reading the payload builder), so
  no downstream system needs a re-push. No production data needs repair: this fixes future writes only.

### Verification

- Negative control red before the fix (4 of 6 cases in `EntitiesController.clearRegonKrs.test.ts`), green after.
- Gates: backend `tsc` clean, `jest src/entities` 155/155 (149 before this pack); frontend `tsc` clean.
  `EntitiesController.clearNip.test.ts` still green with no change to its assertions.
- Clearing proven on local `envikons_myEnvi` by DB read after a real `PUT /entity/749`: Regon `000529820` -> NULL,
  Krs `0000123456` -> NULL, TaxNumber and Name untouched; clearing only `regon` leaves `krs` in place. Test record
  restored afterwards (whole table back to 0 entities with REGON or KRS).
- Post-release smoke on production (read-only): `POST /entities` with the agent token -> HTTP 200, 498 entities.
- Pre-existing `check:cycles` failures (8 cycles, all in ScrumSheet/persons/contracts) are untouched by this
  commit - it adds no imports outside its own test file.

### Rollback

- Code only: revert the commit and redeploy. Nothing to undo in the DB or the environment.

### Links

- Vault pack: `20_projects/Aplikacje/PS.APP.01/plans/archive/2026-09-10-reg-czyszczenie-regonu-i-krs-progress.md`
- `src/entities/EntitiesController.ts`, `src/entities/Entity.ts`, `src/types/types.d.ts`

## 2026-09-10 - GUS multi-record lookup + NIP clearing + GUS status filter (GPO-1..GPO-3)

### Scope

- `GusBirService.lookupByNip` now picks ONE record out of a multi-record registry answer (`search({nip})` returns an
  array when several REGON units share the NIP) and refuses an answer with no name (`GusBirEmptyRecordError`).
- `PUT /entity/:id` with an empty `taxNumber` now clears the column (NULL) and the response is a read-after-write.
- Entity list: new multi-select filter on `Entities.GusStatus` (`gusStatuses` search param).

### Impact

- DB: none (no migration, no data change from this commit).
- ENV: none.
- Deploy: backend `8526fce` -> Heroku **v576** (current, no release-command failure); frontend `8240bb5` ->
  Pages run 34505705720 green. Owner gave GO 2026-09-10.

### Required Actions

- ~~AFTER the release: re-check the 9 production entities that sat at `OK` with an empty snapshot~~ **DONE
  2026-09-10 after v576**: all 9 (201, 323, 331, 450, 524, 525, 691, 765, 776) re-checked via
  `POST /entities/:id/gus/check` with the agent token. New verdicts read back from the production DB:
  DIFF 2, DIFF_MINOR 6, OK 1 - every one now carries the registry name. Control query after the run:
  entities at `OK` with an empty snapshot = **0**.

### Verification

- Negative controls red before the fix, green after: `GusBirService.multiRecord.test.ts` (7 cases),
  `EntitiesController.clearNip.test.ts` (2 cases), one case added to `EntitiesController.gusCheck.test.ts`.
- Gates: backend `tsc` clean, `jest src/entities` 149/149; frontend `tsc` clean, `vitest` 535/535.
- Real registry through the production code path (firm key, read-only): NIP 5250005662 now returns the active
  MPWiK S.A. record with REGON 015314758 and KRS 0000146138; NIP 9110015740 returns the business, not the farm;
  a single-record NIP and a nonexistent NIP behave as before.
- NIP clearing proven on local `envikons_myEnvi` by DB read after a real `PUT /entity/749` (TaxNumber -> NULL,
  restored afterwards). Filter proven against DB counts: DIFF+ERROR = 102 in DB, 102 returned by the route and
  102 shown on screen (96 DIFF + 6 ERROR); a non-dictionary value in the list is dropped by the sieve.

### Rollback

- Code only: revert the commit and redeploy. Nothing to undo in the DB or the environment.

### Links

- Vault pack: `20_projects/Aplikacje/PS.APP.01/plans/archive/2026-09-10-gpo-poprawki-po-packu-gus-progress.md`
- `src/entities/gusBir/GusBirService.ts`, `src/entities/EntitiesController.ts`, `src/entities/EntityRepository.ts`

## 2026-09-10 - GUS entity sync released to production (GUS-5)

### Scope

- Migration `src/entities/migrations/002_add_regon_krs_gus_status.sql` applied on kylos; backend `6420821` deployed
  (Heroku v571, `migrate verify passed`); frontend `017cec1` deployed (GitHub Pages).
- First full sweep of the entity dictionary run on a one-off dyno (`runGusSweepUntilDone`): 416 checked, 21 batches,
  remaining 0. Monthly cron enabled.
- Owner decision D-GUS-5 executed: entities 773 and 714 got their own NIP (via `PUT /entity/:id`); entities 299 and
  38 had `TaxNumber` set to NULL directly in the DB (the edit route skips an empty `taxNumber` and still answers
  with `null` - see Known issues).

### Impact

- DB (production): `Entities.Regon`, `Entities.Krs`, `Entities.GusStatus`, `Entities.GusCheckedAt`,
  `Entities.GusSnapshot` added (`SchemaMigrations` Id 67, `AppliedBy=oram`, `ExecutionMillis=326`, verified in
  `information_schema`); 416 rows got a GUS verdict; 4 rows changed `TaxNumber`.
- ENV: `GUS_SWEEP_CRON_ENABLED=true` on `erp-envi` (release v572); `GUS_SWEEP_CRON_EXPRESSION` left at default.
- Deploy: backend v571 (code), v572 (config); frontend Pages run for `017cec1`.

### Required Actions

- None for release. Backlog (vault, PS.APP.01): empty GUS answer is classified `OK` (entity 776); edit route cannot
  clear a NIP; entity 670 has a NIP with a bad checksum; five test entities sit in `ERROR`.

### Verification

- Backup before schema change: `C:\systems-dev\ps-envi\backups\kylos-przed-gus5-20260910-1021.sql` (12.9 MB,
  104 tables, `Dump completed`).
- Pre-push gates: backend `jest src/entities` 135/135, frontend `tsc` clean + `vitest` 535/535.
- Smoke with agent token: `POST /entities` 200, 497 rows carrying `gusStatus`; `POST /entities/776/gus/check` 200.
- Status distribution read from DB after the sweep: DIFF_MINOR 157, OK 151, DIFF 94, NOT_CHECKED 82, CLOSED 6,
  ERROR 6, NOT_FOUND 2; zero NIP duplicates.

### Rollback

- Code: revert to Heroku v570 / previous Pages build. Schema: `002_add_regon_krs_gus_status_down.sql` (drops the five
  columns, loses verdicts) plus deleting the `SchemaMigrations` row - only after a fresh backup. NIP changes: values
  before the change are in the backup above (773 `896-13-08-068`, 714 `753-23-91-051`, 299 `6750000065`, 38 `8733218153`).
- Cron: `heroku config:unset GUS_SWEEP_CRON_ENABLED -a erp-envi`.

### Links

- Vault pack: `20_projects/Aplikacje/PS.APP.01/plans/2026-09-09-gus-synchronizacja-podmiotow-plan.md`
- Vault pack: `20_projects/Aplikacje/PS.APP.01/plans/2026-09-09-gus-synchronizacja-podmiotow-progress.md`
- `src/entities/migrations/002_add_regon_krs_gus_status.sql`
- `src/entities/gusBir/GusSweep.ts`, `src/entities/EntitiesRouters.ts`

## 2026-09-09 - GUS_BIR_KEY set on production (GUS-0)

### Scope

- Enabled the GUS BIR lookup (`POST /entities/lookup-nip`, "Pobierz z GUS" button) on production by setting the `GUS_BIR_KEY` config var on `erp-envi` (release v570). No code change.

### Impact

- DB: none.
- ENV: `GUS_BIR_KEY` added on `erp-envi` (value from the local secret pointer `C:\systems-dev\common-resources\secrets\gus-bir.env`, never in repo/docs).
- Deploy: config-only release v570.

### Required Actions

- None. FIDman keeps its own dormant lookup until its `.env.prod` gets the same key (separate decision).

### Verification

- Live smoke with agent token: known NIP -> 200 with name/address/REGON/KRS; bad checksum -> 400; valid-but-unknown NIP -> 404.

### Rollback

- `heroku config:unset GUS_BIR_KEY -a erp-envi` (endpoint returns 503 again, nothing else affected).

### Links

- Plan: SB `20_projects/Aplikacje/PS.APP.01/plans/2026-09-09-gus-synchronizacja-podmiotow-plan.md`
- `src/entities/gusBir/GusBirService.ts`, `src/entities/EntitiesRouters.ts`

## 2026-09-10 - RODO pack ROD (ROD-6): person delete blocked when references exist (D-ROD-2 = c) (no schema change, no commits)

### Scope

- `DELETE /person/:id` now refuses with `409 { errorMessage, blockers[] }` when the person has any reference in the DB (module `personReferences` from ROD-8); hard delete only for a person with no trace. Missing/invalid `id` -> `400` (was `500`). New `PersonDeleteBlockedError`, `describeBlockers` (human labels in the message); frontend unchanged (existing ConfirmModal shows `errorMessage` in a danger alert). Owner decision `D-ROD-2` = (c): no anonymization, no new route, no migration.

### Impact

- DB: none (no schema change, no migration).
- ENV: none.
- Deploy: part of the ROD batch. Behaviour change: persons with references stop deleting from the UI (today they cascade, or hit a RESTRICT); they get a 409 that lists what blocks.

### Required Actions

- Owner gate `G-ROD-2`: review the refusal on a copy (non-destructive - it blocks, it does not delete).
- After backend release, smoke: try deleting a person with references from the "Osoby" screen -> red message lists them, person stays; delete a synthetic person with no references -> gone.

### Verification

- Full jest 156/157 suites, 1564 tests, 0 failed; `tsc` clean. Live probe: 409 with blockers (linked person), 200 (unlinked), 400 (no id); inventory before = after (448/436/16/0).

### Rollback

- Before release: `git checkout -- .` (nothing committed). No data or schema change to undo.

### Links

- Vault: `20_projects/Aplikacje/PS.APP.01/plans/2026-09-07-rod-dane-osobowe-progress.md` (session 10).

## 2026-09-10 - RODO pack ROD (ROD-9): release package - staged rollout order and smoke checks (no code change, no commits)

### Scope

- Final evidence checkpoint. No schema/env/code change in this session; migrations 008 (account events, ROD-3) and 009 (account backfill, ROD-5 step 1) already in the repo, applied locally. Commit, push and smoke test are the owner's (gate G-ROD-3).

### Impact

- DB: none new. 008/009 applied locally; on production behind gate G-ROD-1.
- ENV: none.
- Deploy: corrects the plan's "each checkpoint releases on its own" - false. Six closed checkpoints are interleaved in the same files (PersonRepository.ts, PersonsRouters.ts, types.d.ts) and the full suites only ran on the whole tree. Release in three stages: DB -> one backend push -> one frontend push.

### Required Actions

- Stage 1 (DB, production): `cross-env NODE_ENV=production ts-node src/scripts/persons-legacy-account-report.ts` (sections A-taken/B-taken/H and the agent line need a human decision) -> DB backup -> `yarn migrate:apply` (008 and 009) -> `yarn migrate:verify`.
- Stage 2 (backend push `main`): release gate = migrate verify only.
- Stage 3 (frontend push `master`, Pages Actions); Ctrl+F5 after (service worker envi-pwa-v3).

### Verification

- Full backend jest 147/148 suites, 1452 tests, 0 failed; full frontend vitest 57 files, 514 tests, 0 failed; `tsc` clean in both repos. Local visual review of the two touched windows; synthetic person 631 created and deleted, inventory before = after; no e-mail sent.

### Rollback

- Before release: `git checkout -- .` in both repos plus removing new files. Migration 009 is data (may stay); 008 is a new unused table (may stay or `DROP TABLE PersonAccountEvents`).

### Links

- Vault: `20_projects/Aplikacje/PS.APP.01/plans/2026-09-07-rod-dane-osobowe-progress.md` (session 9).

## 2026-09-08 - RODO pack ROD (ROD-5 step 1): PersonAccounts is the only source of role, login e-mail and Google identity; data migration 009

### Scope

- Reads of the legacy account columns in `Persons` (`SystemRoleId`, `SystemEmail`, `GoogleId`, `GoogleRefreshToken`) removed from code: `PersonRepository` (persons list; `getSystemRole` used by Google login, the agent token layer and scrum checks; FIDman user source), `StaffMemberAdminRepository` (permissions window), `LetterRepository` (agent-created flag), `RoleRepository`, `PublicProfileSubmissionRepository`, `gd-migration-reachability.ts`. The legacy read paths and the `PERSONS_MODEL_V2_LEGACY_READ` flag are gone. Identity now requires an **active** `PersonAccounts` row with a role; a person without one gets `undefined` from `getSystemRole` (before: every person had a row through the `NOT NULL DEFAULT 5` legacy role).
- New read-only report `yarn persons:legacy-report` (ids only, never names or addresses): who migration 009 will touch and who needs a manual decision.
- Legacy columns stay until step 2 (a separate release after a week of silence). Do not add a DROP migration before step 1 is released.

### Impact

- DB: `src/persons/migrations/009_backfill_person_accounts_from_legacy.sql` - **data only, additive, idempotent**: creates an account for a person without one whose legacy columns carry a real value (e-mail, Google id, or a role other than the column default 5); fills an empty account e-mail from the legacy column when the address is free; fills an empty account role. Applied locally on `envi_16_06` on 2026-09-08 (0 rows on the base data; logic proven on 8 synthetic persons, created and deleted in the session). Legacy columns untouched.
- ENV: `PERSONS_MODEL_V2_LEGACY_READ` removed from `.env.example` (no reader left in code).
- Deploy: **the Heroku `release` gate only verifies and fails the release while a migration is pending - it applies nothing.** Order: report on production -> DB backup -> `yarn migrate:apply` (NODE_ENV=production) for 008 and 009 -> `yarn migrate:verify` -> push backend -> push frontend (ROD-3 UI). The ROD-0..ROD-3 entry below is corrected accordingly.

### Required Actions

- Before `apply` on production run `cross-env NODE_ENV=production ts-node src/scripts/persons-legacy-account-report.ts`; sections `A-taken`, `B-taken`, `H` and the agent line need a human decision (e-mail taken by another account; disabled account that today logs in through the legacy column; agent e-mail present only in the legacy column).
- Owner review of 008 + 009 (pack gate `G-ROD-1`). Role mismatches (report section `F`) are settled by owner decision `D-ROD-8`: the account is the truth, no data change.
- Behaviour changes to accept consciously: a disabled account (`PersonAccounts.IsActive = 0`) no longer logs in through the legacy e-mail; a person without an account shows an empty role in lists instead of "EXTERNAL_USER"; with scrum sheet sync enabled (`SCRUM_SHEET_SYNC_ENABLED` not `false`) a task owner without an account raises "Użytkownik nie zarejestrowany w systemie" instead of being silently skipped.

### Verification

- `tsc --noEmit` clean; full jest suite 142/142 suites, 1432 tests green; grep of the legacy columns in `src` (outside `migrations/` and tests) = 0 code hits; migration dry-run in a rolled-back transaction 0/0/0 rows; synthetic-data run plus a `getSystemRole` probe through the real code before/after; live `POST /persons` on the dev server (448 persons, role distribution equal to the accounts table).

### Rollback

- Code: revert the commit. Data written by 009 may stay (accounts and filled fields are real); the previous COALESCE code works with them unchanged.

### Links

- Vault: `20_projects/Aplikacje/PS.APP.01/plans/2026-09-07-rod-dane-osobowe-progress.md` (session 5).

## 2026-09-08 - RODO pack ROD (ROD-0..ROD-3): dev session-store guard, persons list scoping, account read without tokens, account change events

### Scope

- ROD-0: `assertDevSessionStoreIsolated` (`src/setup/loadEnv.ts`) compares the Mongo **host and database** instead of the whole URI string. The string compare was defeated by a trailing slash: `.env.development` pointed at the production Atlas and dev sessions (and `SessionRevoker`) hit the production `sessions` collection. Dev now needs its own MONGO_URI (this laptop: Docker `ps-mongo-dev`, `mongodb://127.0.0.1:27017/ps_dev?serverSelectionTimeoutMS=120000`); the server refuses to start otherwise (intended).
- ROD-1: `POST /persons` returns the full person shape only to `STAFF_ROLES`; every other role (EXTERNAL_USER, ENVI_COOPERATOR, CONTRACT_WORKER, CLIENT) gets `{id, name, surname, email, _nameSurnameEmail}` (`src/persons/personsListVisibility.ts`). Measured before the change: EXTERNAL_USER received phones, entity, position, comment, systemEmail and role of all 448 persons.
- ROD-2: `GET /v2/persons/:id/account` no longer selects or returns `googleRefreshToken` / `microsoftRefreshToken` (`PersonRepository.getPersonAccountV2`). Token columns **stay** (owner 2026-09-08: Microsoft login planned next to Google) - no migration.
- ROD-3: new table `PersonAccountEvents` (migration 008) and module `src/persons/accountEvents/`. `PUT /v2/persons/:id/account`, `PUT /v2/persons/:id/project-assignments` (now through the new `ProjectAssignmentsController`, one transaction) and `PUT /admin/staffMember/:id` write one event per changed value **in the same transaction** as the change, author = session person (`req.session.userData.enviId`). `GET /v2/persons/:id/account-events` (USER_MANAGEMENT_ROLES) reads them. Tokens are never written to events (closed field list). Frontend (separate repo): section "Ostatnie zmiany konta" in the permissions modal.

### Impact

- DB: `src/persons/migrations/008_create_person_account_events.sql` - **additive** (new table; FKs to Persons: `PersonId` ON DELETE CASCADE, `EditorId` ON DELETE SET NULL). No change to existing tables or data. Applied locally on `envi_16_06` on 2026-09-08. Safe to auto-run on release together with the code.
- ENV: no new keys. `.env.development` must carry its own MONGO_URI (different host or database than `.env`).
- Deploy: backend first (release gate runs migration 008), then frontend. No data migration, no backfill.

### Required Actions

- Owner review of migration 008 before release (pack gate `G-ROD-1`).
- Owner confirmation that ENVI_COOPERATOR gets the trimmed persons list (`D-ROD-1` (a)); otherwise variant (b) - only persons from their contracts.
- After release, smoke: open a person in "Personel i uprawnienia", change one flag, reopen - "Ostatnie zmiany konta" shows the row with author and date.

### Verification

- Backend: `tsc --noEmit` clean; jest: `loadEnv.test` (10), `personsListVisibility.test` (7) + `PersonsRouters.p3d.contract`, `getPersonAccountV2.rod2.test`, `PersonAccountEventsController.test` (4); live probes on the local server (7 roles on `POST /persons`, `GET account` shape, events written for a synthetic person and read back with author).
- Frontend: vitest `AccountEventsList.test`, `StaffMemberModalBody.test`; `tsc --noEmit`.

### Rollback

- Code: revert the commits (backend, then frontend). The empty/unused table may stay; otherwise `DROP TABLE PersonAccountEvents` - nothing else references it.

### Links

- Vault: `20_projects/Aplikacje/PS.APP.01/plans/2026-09-07-rod-dane-osobowe-progress.md` (sessions 1-3).

## 2026-09-04 - Persons and accounts: one account write path, role gates on account and person routes (pack PER)

### Scope

- `PUT /admin/staffMember/:personId` writes module flags and `isActive` only; `systemRoleId` in the body is ignored. Role, system e-mail, FIDman flag and project scope go exclusively through `PUT /v2/persons/:personId/account` (the only path that invalidates sessions, seeds default flags and queues the FIDman `user.upsert` push).
- New module `src/setup/Sessions/requireUserManagementRole.ts`: `USER_MANAGEMENT_ROLES` (ADMIN, ENVI_MANAGER) gates `GET/PUT /v2/persons/:id/account`, `PUT /v2/persons/:id/project-assignments` and the legacy `PUT /user/:id`, `POST /systemUser`; `STAFF_ROLES` (ADMIN, ENVI_MANAGER, ENVI_EMPLOYEE) gates `POST /person`, `PUT /person/:id`, `DELETE /person/:id`. Gates answer `403 { errorMessage: 'Brak uprawnień do zarządzania kontami' }` directly, not via `next(error)` (that would become a 500 with an error report to the team).
- `PUT /person/:id` no longer writes account fields (`systemRoleId`, `systemEmail`); legacy `PUT /user/:id` keeps its own field list and still does (kept on purpose: it is the only route that refreshes the scrum sheet).
- `POST /admin/staffMembers` returns `SystemEmail`, `FidmanEnabled`, `EntityName` and `_fidmanSync` (the person's most recent `user.upsert` outbox row: status, skip reason with its label, last error, attempts, date, direction), and accepts `scope: 'permissions' | 'users' | 'all'` (default `permissions` = has a StaffMembers row; any unknown value resolves to `permissions`, never wider), `_entities`, `personId`; `includeWithoutPermissions` is gone.
- Fix: saving flags from the admin panel for a person with a scoped role (CONTRACT_WORKER, CLIENT) no longer deletes that person's project assignments (the old client handler read the role from the response and got `undefined`).
- `PUT /v2/persons/:personId/account` recognises a caller changing their **own** role: after the save it destroys the caller's own session through the session middleware and answers with `_selfSessionRevoked: true`, so the client can explain and log out. Before this fix the session-touch at response end failed (`Unable to find the session to touch`, the controller had already deleted the session from the store) and the error middleware tried to answer twice (`Cannot set headers after they are sent`) - an error report on every self role change. Pre-existing bug, exposed by the owner's own test.
- Frontend counterpart (separate repo, `master`): the "Dodawanie użytkowników" window is removed, `#/admin/systemUsers` redirects to `#/admin/staffMembers`, account creation moves to "Personel i uprawnienia".

### Impact

- DB: none. No schema change, no migration. The columns used (`PersonAccounts.FidmanEnabled`, `FidmanSyncOutbox.Kind = 'user.upsert'`) have been on production since 2026-08-16 (pack GLO).
- ENV: none.
- Deploy: **server before client.** Old client with the new server: role changes made from the admin panel are silently not applied (flags are), and ENVI_EMPLOYEE still sees a menu entry that now answers 403. New client with the old server: the role is written by two paths at once. Keep the gap between the two deploys short.
- Behaviour change visible the moment this ships: ENVI_COOPERATOR, EXTERNAL_USER, CONTRACT_WORKER and CLIENT sessions get 403 on account and person routes (they never had a screen for them); ENVI_EMPLOYEE loses account creation and role editing but keeps the address book.

### Required Actions

- Deploy in order: backend `main` (the Heroku `release` gate has no new migration to verify), then frontend `master` (GitHub Pages via Actions).
- Until the frontend is deployed, do not edit persons with a scoped role from the admin panel (the production bug fixed here).
- Smoke test on production as ADMIN: open "Personel i uprawnienia", toggle and revert one flag on your own account, open `#/admin/systemUsers` (must redirect). Do not enable the FIDman checkbox as a test - it queues a real push.

### Verification

- `npx tsc --noEmit` clean. Full suite on the tree to be committed (2026-09-04, after the owner's review fixes): 1406 passed, 3 failed - the pre-existing ones (`KsefXmlBuilder` 2, `OffersController` 1), 3 skipped. `GusBirService` passes once `bir1` is installed (`yarn install --frozen-lockfile`); it was not a code failure. `yarn check:cycles`: no new cycle (8 pre-existing).
- Live probes on the local server with mock sessions per role (2026-09-03): EXTERNAL_USER and ENVI_EMPLOYEE get 403 on every account route; ENVI_EMPLOYEE still gets 200 on `POST /persons` and `PUT /person/:id`; ADMIN and ENVI_MANAGER get 200 on `GET .../account`; no session gets 401. `systemRoleId` in the flags body does not change the role; the FIDman queue receives `user.upsert` from the panel.
- Own-role change reproduced locally with a mock session: before the fix 200 + a new bug-event pair per attempt; after the fix 200 with `_selfSessionRevoked: true`, next request 401, bug-event count unchanged.
- Local dev DB only; production untouched.

### Rollback

- Revert the source commit and redeploy (server first, then the client revert). No data rollback: no schema change; accounts created through the new window are ordinary rows.

### Links

- `src/setup/Sessions/requireUserManagementRole.ts`
- `src/persons/PersonsRouters.ts`
- `src/Admin/StaffMembers/StaffMembersController.ts`
- `src/Admin/StaffMembers/StaffMemberAdminRepository.ts` (scope, `_fidmanSync`)
- Vault: `20_projects/Aplikacje/PS.APP.01/plans/2026-09-03-per-personel-i-konta-progress.md` (session 7)

## 2026-09-02 - Absence type dictionary carries `allowsPartialDay`

### Scope

- `AbsenceTypeData`, the `AbsenceType` model, the dictionary `SELECT` and `AbsenceTypeValidator` all carry `allowsPartialDay`. Default is `true`, matching the column default; the write path needs no change because `ToolsDb` maps model fields to columns.
- Frontend: a checkbox in the absence-type modal and a "Na godziny" column in the list. `AbsenceTypesSearch` column widths were re-balanced to total 11, because `FilterableTableRow` renders the row action menu as a separate `Col xs="1"` outside `tableStructure`.
- No hard-coded rule ties partial days to any type name. `L4` is off only because migration `005` seeded it that way; the panel can turn it on.

### Impact

- DB: no schema change. `ScrumboardAbsenceTypes.AllowsPartialDay` comes from migration `005`, which must already be applied.
- ENV: none in the repo. Note for whoever runs this locally: the XAMPP `mysql` service is set to manual start and `Start-Service` needs elevation; `mysqld --defaults-file=C:\xampp\mysql\bin\my.ini --standalone` brings the same instance up without it.
- Deploy: **server before client.** The client now sends and reads `allowsPartialDay`; a server without this change would drop it silently on save.

### Required Actions

- Local dev only. Nothing applied or deployed to production.
- When verifying UI locally, unregister the app's service worker first (`envi-pwa-v3` cache). It served a stale `bundle.js` during this work while the dev server was already serving new code - a visual review would have confirmed a screen that no longer existed. Warning sign: `transferSize: 0` for `bundle.js`.

### Verification

- `npx tsc --noEmit` clean in both repos. Dictionary validator suite 21 passed (5 new). Frontend `vitest` 120 passed. Full server suite: 1342 passed, 3 failed - five more green than before this change and no new red; the failures are the known `KsefXmlBuilder` (2) and `OffersController` (1) plus `GusBirService`, whose suite cannot resolve the `bir1` module on this machine.
- Live UI: the list shows the new column with Tak for five types and Nie for `L4`, matching the database. In an active row all six columns (five from `tableStructure` plus the action menu) share the same `top`, so the menu did not wrap; no horizontal overflow; the modal's save button stays inside the dialog; layout also checked at 375 px width.
- Round trip measured both ways: checkbox on -> `AllowsPartialDay = 1` -> `POST /scrumboard/vacation` with hours on `L4` returns 200 and stores 0.5 day; checkbox off -> `0` -> the same request returns 400 with the contract message.
- Known pre-existing wart, not introduced here: right after saving a type, the "Użyć" column shows `0` until the list is refreshed, because the edit route returns the validator payload, which carries no usage count.

### Rollback

- Revert the source changes. The database column can stay: an unread column changes nothing for the old code.

### Links

- `src/Admin/AbsenceTypes/AbsenceTypeValidator.ts`
- `src/scrumboard/migrations/005_add_partial_day_absences.sql`

## 2026-09-01 - Partial-day absences (hours): server logic, local only

### Scope

- Vacation accounting switched to whole minutes (`MINUTES_PER_DAY = 480`); days are derived only for display and for the stored `WorkingDaysCount`. Fractions never accumulate, so a pool that fits to the minute is not rejected by float drift.
- `POST /scrumboard/vacation` and `PUT /scrumboard/vacation/:id` accept `startTime` / `endTime` (`"HH:MM"` or null; both null = whole day, the pre-existing behaviour).
- Six input rejections, all `400` via `BadRequestError`: type does not allow partial days, hours on a multi-day range, hours on a weekend, end not later than start, 8 h or more, and a date range already taken by another absence of the same person.
- `GET /scrumboard/vacations` and `/scrumboard/vacations/weekCounts` may now return fractional day counts; the type dictionary in the year payload carries `allowsPartialDay`.
- Two adjacent throws converted from bare `Error` to `BadRequestError` (unknown absence type, pool exhausted) and a malformed date now yields `400` — all three were user input errors that used to surface as `500` with an error report to the team.
- No schema change in this step; migration `005` is the prerequisite.

### Impact

- DB: no schema change. Migration `005` must already be applied, otherwise `StartTime` / `EndTime` do not exist and every read of the vacations screen fails.
- ENV: none.
- Deploy: **server before client.** The client has no hour fields yet, so shipping the server alone is safe; shipping a client that sends hours to a server without this change is not.
- Behaviour change visible to users the moment this ships: a second absence for the same person in an already occupied date range is refused. Production was checked on 2026-09-01 and holds no such overlaps, so no existing row is trapped; re-check right before the production migration.

### Required Actions

- Local dev DB only. Nothing applied or deployed to production.
- Re-run the overlap check on production before the rollout of this code.

### Verification

- `npx tsc --noEmit` clean. Full suite: 1337 passed, 3 failed - the three pre-existing ones (`KsefXmlBuilder` 2, `OffersController` 1) plus `GusBirService` whose suite cannot resolve the `bir1` module on this machine. Nothing in the scrumboard area is red.
- 60 new tests across `vacationPartialDay.test.ts`, `vacationsControllerPartialDay.test.ts` and the extended `ScrumboardValidator.test.ts`, including a negative control: for whole-day ranges the new minute-based arithmetic returns numbers identical to `countWeekdays`.
- Live routes on the local server, person `test test`: 4 h of care saved as `0.5` day; a second 4 h filled a 2-day pool exactly to the minute and was accepted; one more hour was refused with `Brak dostępnych dni opieki (pula: 2, wykorzystane: 2, żądane: 0,13)`. All six contract rejections returned `400` with the contract wording. Edit walked 4 h -> 2 h -> whole day -> two days without a self-collision. Weekly counters returned `0.5`.
- Every test row was deleted afterwards and the temporarily raised care pool restored; the absence table returned to its pre-test fingerprint.

### Rollback

- Revert the source changes; `005` may stay applied, since empty `StartTime` / `EndTime` mean a whole day and the old code ignores both columns.

### Links

- `src/scrumboard/vacations/vacationDateUtils.ts`
- `src/scrumboard/vacations/ScrumboardVacationsController.ts`
- `src/scrumboard/ScrumboardValidator.ts`

## 2026-09-01 - Partial-day absences (hours): schema only, local DB

### Scope

- `ScrumboardAbsenceTypes.AllowsPartialDay` (BOOLEAN, default TRUE): per-type switch "this type may be taken in hours". Seeded FALSE for `L4`.
- `ScrumboardAbsences.StartTime` / `EndTime` (TIME, nullable): both NULL means a whole day, so every existing row stays valid without conversion.
- `ScrumboardAbsences.WorkingDaysCount` widened from `INT` to `DECIMAL(5,2)` to hold a fraction of a day.
- No application code changed in this step; reading, validation and UI land in later checkpoints.

### Impact

- DB: three columns added/changed on the two vacation tables. The 20 existing absence rows are untouched.
- ENV: none.
- Deploy: apply `src/scrumboard/migrations/005_add_partial_day_absences.sql` before deploying code that reads `startTime`/`endTime` or writes fractional day counts.

### Required Actions

- Applied on local `envi_16_06` on 2026-09-01 with the MySQL CLI, not with `yarn migrate:apply`: the local ledger holds 6 of the repo's 64 migrations, so `apply` would have run 58 unrelated pending migrations against the dev DB.
- **NOT applied on kylos.** Production rollout is a separate, owner-gated step.
- On production use the runner (`yarn migrate:apply`) so the release `migrate verify` gate stays green, then read the effect back: a green verify is not evidence.

### Verification

- Pre-check: `AllowsPartialDay`, `StartTime`, `EndTime` absent; `WorkingDaysCount int(11)`.
- Post-check by schema read (`SHOW CREATE TABLE`): all three columns present with intended types and comments; `L4` = 0, the other five types = 1.
- Data untouched: 20 rows, `MD5(GROUP_CONCAT(...))` fingerprint identical before and after (`da2d2e00...`), every `StartTime`/`EndTime` NULL.
- Idempotency: second run exits 0 with `Note (Code 1060) Duplicate column name` only; fingerprint and column counts unchanged (11 / 7).
- Runtime: `GET /scrumboard/vacations?year=2026` returns HTTP 200 and `workingDaysCount` is still a JSON number. mysql2 hands `DECIMAL` back as a string (`"7.00"`); `ScrumboardAbsence` normalises it with `Number()`.
- Rollback exercised, not just written: the `_down` file dropped the three columns and restored `WorkingDaysCount int(11)`, and the data fingerprint returned to its pre-migration value. `005` was then re-applied, so the dev DB sits in the intended end state.

### Rollback

- `src/scrumboard/migrations/005_add_partial_day_absences_down.sql`. Destructive once hourly absences exist: `INT` rounds the fractions and dropping the TIME columns loses the hours. Check both guard counts are 0 first (queries in the file header).

### Links

- `src/scrumboard/migrations/005_add_partial_day_absences.sql`
- `src/scrumboard/migrations/005_add_partial_day_absences_down.sql`

## 2026-08-25 - WYK-3: FidmanSyncEnabled rollout to production

### Scope

- Migration `012` applied on kylos, server and client deployed, and the marker switched on by contract id for the 30 contracts that are meant to stay in FIDman. Everything else is now excluded, which is the point: an edit of an excluded contract no longer recreates it in FIDman, so the FIDman-side cleanup of the 150 shells can finally hold.
- Six dead `FAILED` outbox rows closed administratively (`SENT`, original error preserved in `LastError`). Five belonged to contracts on the deletion list; the sixth carried a July snapshot of a contract that stays in scope. All six were superseded by a later successful send for the same contract, and all six would have revived had anyone raised the drainer attempt limit.

### Impact

- DB: `Contracts.FidmanSyncEnabled` added (migration `012`, ledger id 65, `ExecutionMillis=86`); 30 rows set to `1`; 6 `FidmanSyncOutbox` rows moved `FAILED` -> `SENT`.
- ENV: none. No new key, `.env.example` untouched.
- Deploy: **yes.** Release **v554** = commit `7da039b` on `erp-envi`, current, no "release command failed", `web.1` up. Client `ENVI.ProjectSite` `master` = `e2eb745`.

### Required Actions

- The order used was DB backup -> migration -> **switch the 30 markers on** -> deploy. This differs from the original plan (deploy before the switch) on purpose: with the column all zeros, deploying first opens a window in which NOTHING syncs. Switching first keeps the old type-only rule in force until the deploy lands, so there is no gap.
- The negative control on production (edit an excluded contract, confirm no queue row and no change in FIDman) is a separate owner-gated step (`WYK-4`), not part of this rollout.

### Verification

- Pre-flight on live production: outbox `PENDING` = 0; allowlisted types still 180, all linked, zero links outside those types; the set to enable recomputed from scratch = **30**, matching bucket (c) of the RAT report by FIDman id with zero differences.
- After the write, read back through a second, independent connection: exactly 30 contracts with the marker, **zero of them outside the allowlisted types**, **zero of them on the 150-contract deletion list**, zero `FAILED`, zero `PENDING`.
- Server suite: 1253 passed, 3 failed — the same three pre-existing env-dependent failures (`KsefXmlBuilder` 2, `OffersController` 1). No new reds.
- Smoke: a real user `POST /letterReact` returned 200 on v554 ninety seconds after the deploy.

### Rollback

- Restore point: `C:\systems-dev\ps-envi\backups\kylos-przed-wyk3-20260825-1006.sql` (full dump taken immediately before the migration).
- `012_..._down.sql` drops the column and destroys the marker, which is a human decision per contract that no script can recompute. Dump `SELECT Id, Number, FidmanSyncEnabled FROM Contracts WHERE FidmanSyncEnabled = 1` first and roll the server code back together with the schema.

### Links

- `src/contracts/fidmanSync/FidmanSync.ts` (`isFidmanSyncEligible`, `retryOrPushFidmanContract`)
- 20_projects/Aplikacje/PS.APP.01/plans/2026-08-23-wyk-wykluczenia-synchronizacji-plan.md

## 2026-08-23 - Contracts.FidmanSyncEnabled (zakres synchronizacji do FIDmana)

### Scope

- New column `Contracts.FidmanSyncEnabled` (migration `012`): whether a contract is in scope of the PS -> FIDman sync. Until now the scope was decided by contract type alone, so any edit of any allowlisted-type contract recreated it in FIDman — including contracts deliberately deleted there. The owner reversed the rule: everything is excluded by default, only explicitly marked contracts go out.
- The outbox gate is now `isFidmanSyncEligible()` (type allowlist AND the marker) instead of `isFidmanContractType()` alone, in both the add and the edit path of `ContractsController`.
- Project and entity scope is derived from the marker on their contracts (`projectHasSyncedContract` / `entityHasSyncedContract`); neither gets its own column.
- The "Integracja z FIDmanem" contract-list filter and `src/scripts/fidman-backfill.ts` follow the same condition.

### Impact

- DB: `Contracts` gained `FidmanSyncEnabled TINYINT(1) NOT NULL DEFAULT 0`. No rows are updated by the migration.
- ENV: none.
- Deploy: **behaviour changes the moment this ships.** After the migration every contract has `0`, so the sync to FIDman stops for ALL contracts until the marker is switched on by name. This is intended, but it means server code and migration must go out together, and the marker backfill is a separate, owner-gated step.

### Required Actions

- Apply migration `012` before deploying this server code (the gate queries the column; old schema + new code = failing query).
- Before the production migration, confirm the outbox has zero `PENDING` rows — the gate guards the ENTRANCE to the queue, so anything already queued is out of its reach.
- After the migration, switch the marker on by contract id for the contracts that are meant to stay in FIDman. Until then nothing syncs.
- Note for delivery: rows already sitting in the queue as `FAILED`/`SKIPPED` can still be delivered by the drainer under the old rule. If any of them belongs to a contract meant to be excluded, close those rows explicitly.

### Verification

- Local `envikons_local`: `information_schema.COLUMNS` confirms `tinyint(1)`, `IS_NULLABLE = NO`, `COLUMN_DEFAULT = 0`; all 802 contracts read `0` after the migration.
- Tests: contract edit without the marker enqueues nothing, contract edit with the marker enqueues as before (positive control), a project whose contracts are all excluded enqueues nothing, and a contract save that does not carry the marker leaves the column out of the `UPDATE` entirely.

### Rollback

- `012_add_fidman_sync_enabled_to_contracts_down.sql` drops the column. Back up rows with the marker set first — it records a human decision per contract and no script can recompute it. Roll the server code back together with the schema.

### Links

- `src/contracts/migrations/012_add_fidman_sync_enabled_to_contracts.sql`
- `src/contracts/migrations/012_add_fidman_sync_enabled_to_contracts_down.sql`
- `src/contracts/fidmanSync/FidmanSync.ts` (`isFidmanSyncEligible`)

## 2026-08-22 - Contracts_Entities.IsLeader (lider konsorcjum)

### Scope

- New optional column `Contracts_Entities.IsLeader`: which contractor of a consortium is its leader. The marker sits on the contract-entity link row — not on the contract, and not as a new `ContractRole` enum value; the reasoning and the rejected alternatives are in the migration header.
- File number is `011` because `010` is carried by **two** different files in this directory. Take the next free number by listing the directory, not by counting.

### Impact

- DB: `Contracts_Entities` gains `IsLeader TINYINT(1) NOT NULL DEFAULT 0`. Additive and optional — no existing row changes meaning, nothing becomes required, and a contract with no leader stays a normal state rather than missing data.
- ENV: none. No new key, `.env.example` untouched.
- Deploy: **the migration must be applied on kylos BEFORE the code is pushed.** The Heroku `release: migrate verify` gate fails on ANY migration file it does not find in the ledger, not only on a drift. Pushing first fails the release and production keeps serving the previous version.

### Required Actions

- Applied on local `envikons_myEnvi` and `envikons_local` on 2026-08-22. **NOT applied on kylos** — production rollout is a separate, owner-gated step.
- Rollout order is mandatory, not a suggestion: production DB backup → `migrate apply` on kylos (`apply`, never `baseline` — baseline records the file as applied without running it) → push `PS-nodeJS` `main`, which is the production deploy itself (no staging) → push `ENVI.ProjectSite` `master` last, because a screen asking for a field the API does not know yet is broken.
- Run `npx jest src/contracts` and `npx tsc --noEmit`.

### Verification

- Read `information_schema.COLUMNS` for `Contracts_Entities` before and after. A green `migrate verify` and a row in `SchemaMigrations` are NOT evidence here.
- `SELECT COUNT(*), SUM(IsLeader) FROM Contracts_Entities` — the sum must be `0` straight after the migration: no contract may acquire a leader by accident.

### Rollback

- `src/contracts/migrations/011_add_is_leader_to_contracts_entities_down.sql` exists: `ALTER TABLE Contracts_Entities DROP COLUMN IF EXISTS IsLeader`. It destroys data — dump the marked rows first: `SELECT ContractId, EntityId, ContractRole, IsLeader FROM Contracts_Entities WHERE IsLeader = 1`.

### Links

- `src/contracts/migrations/011_add_is_leader_to_contracts_entities.sql`
- `src/contracts/migrations/011_add_is_leader_to_contracts_entities_down.sql`
- `documentation/team/operations/db-changes.md`

## 2026-08-01 - MailScans (znacznik ostatniego skanu skrzynki)

### Scope

- New table `MailScans`, one row per `(Account, Mailbox)`: how far the mailbox was scanned, when, and by whom.
- New routes `GET /mailScan` (read, `scan: null` = never scanned) and `POST /mailScan` (advance after a finished run).

### Impact

- DB: `MailScans` created, `UNIQUE (Account, Mailbox)`, FK `MailScans_Person_ibfk` to `Persons`.
- ENV: none.
- Deploy: apply `003_create_mail_scans.sql` **before** deploying the code — `POST /mailScan` fails without the table.

### Required Actions

- Apply `src/letters/migrations/003_create_mail_scans.sql` on the target DB together with the still-unapplied `002_create_incoming_mails.sql`.
- Run `npx jest src/letters/incomingMails`.

### Verification

- Read `information_schema` before and after; a green migration ledger is not evidence.
- The advance-only and never-in-the-future rules live in the SQL of `MailScanRepository.advance`, not in the app — verify on a live DB, not only by unit test.

### Rollback

- `DROP TABLE MailScans;` — no other table references it.

### Links

- `src/letters/migrations/003_create_mail_scans.sql`
- `src/letters/incomingMails/MailScanRepository.ts`

## 2026-07-31 - IncomingMails (koperta pisma przychodzącego) + Letters.IncomingMailId

### Scope

- New table `IncomingMails`: an inbox message stored as a record (`MessageId`, `Account`, `Subject`, `Body`, `From`, `To`, `Date`, `EditorId`).
- New nullable column `Letters.IncomingMailId` with FK to `IncomingMails.Id` — one mail can carry several letters, a mail without a letter is a valid row.
- New route `POST /incomingMail`: registers the envelope or returns the existing one (`isNew: false`).

### Impact

- DB: `IncomingMails` created; `Letters` gained `IncomingMailId` + constraint `Letters_IncomingMail_ibfk`.
- ENV: none.
- Deploy: apply `src/letters/migrations/002_create_incoming_mails.sql` before deploying code that writes `IncomingMailId`.

### Required Actions

- Applied on local `envikons_myEnvi` on 2026-07-31. **NOT applied on kylos** — production rollout is a separate, owner-gated step.
- Run `yarn jest src/letters` and `npx tsc --noEmit`.

### Verification

- Pre-check: `IncomingMails` absent, `Letters.IncomingMailId` absent.
- Post-check by schema read (`SHOW CREATE TABLE`, `information_schema.KEY_COLUMN_USAGE`): table present with `UNIQUE (MessageId)`, column present, FK present. A green `migrate verify` is not accepted as evidence here.
- Runtime: registering the same message twice creates one envelope and one letter; the second pass returns `isNew: false` and is reported as a skip.

### Rollback

- `ALTER TABLE Letters DROP FOREIGN KEY Letters_IncomingMail_ibfk; ALTER TABLE Letters DROP COLUMN IncomingMailId; DROP TABLE IncomingMails;`

### Links

- `src/letters/migrations/002_create_incoming_mails.sql`
- `src/letters/incomingMails/`

## 2026-07-23 - CaseTypeFolders cache (GD link for shared case-type folders)

### Scope

- Case types that are NOT unique-per-milestone share one GD folder across all cases of that type within a milestone; that folder's ID was never persisted anywhere, only individual `Cases.GdFolderId`.
- Added `CaseTypeFolders (MilestoneId, CaseTypeId, GdFolderId)` cache table (PK on the pair). `ContractsWithChildrenRepository.find()` now LEFT JOINs it directly (`CaseType.gdFolderId`/`_gdFolderUrl` in the tree response) - no live Drive API calls on the read path anymore.
- `Case.createFolder()` now sets `this._type.gdFolderId` when it resolves/creates the shared type folder; `CasesController.persistCaseTypeFolder()` upserts it into `CaseTypeFolders` after create/edit-folder calls (best-effort, does not block the main flow) - so all NEW case-type folders self-populate the cache going forward.
- OLD case-type folders predate this and have no row yet. One-time backfill script `src/scripts/backfill-case-type-folders.ts` (dry-run by default, `--apply` to write) finds missing `(MilestoneId, CaseTypeId)` pairs via `Cases.GdFolderId`, resolves each via a single Drive `parents[0]` lookup, and upserts.
- Reverted an earlier in-session draft that instead ran the Drive lookup live inside `ContractsWithChildrenController.find()` on every request (via a `BaseController`/`withAuth` refactor) - removed, since neither caller (`/contractsWithChildren` router, `ScrumboardReportController`) passes `auth`, so it would have silently fetched a fresh OAuth token + hit Drive API on every tree load.

### Impact

- DB: new table `CaseTypeFolders`. Additive only, no existing table touched.
- ENV: none.
- Deploy: apply `src/contracts/milestones/cases/caseTypes/migrations/005_case_type_folders.sql` before/with backend deploy. Then run `yarn backfill:case-type-folders` (dry-run) to see how many old pairs are missing, then `yarn backfill:case-type-folders:apply` to populate them (needs `REFRESH_TOKEN` in env).

### Required Actions

- Apply migration 005 on development and production.
- Run the backfill script (dry-run first) once per environment after the migration lands, so existing case-type folders get their GD link without waiting for someone to next create/edit a case of that type.

### Verification

- `yarn build` (tsc) passes.
- Targeted jest run for `src/contracts` in progress at time of writing - see next session/agent for pass/fail before marking rollout-safe.

### Rollback

- `src/contracts/milestones/cases/caseTypes/migrations/005_case_type_folders_down.sql` (drops the table) + revert the code (JOIN, `persistCaseTypeFolder`, `CaseType.setGdFolderIdAndUrl`, backfill script).

### Links

- `src/contracts/milestones/cases/caseTypes/migrations/005_case_type_folders.sql`
- `src/contracts/milestones/cases/caseTypes/CaseTypeFolderRepository.ts`
- `src/scripts/backfill-case-type-folders.ts`
- `src/contracts/ContractsWithChildrenRepository.ts`, `src/contracts/milestones/cases/CasesController.ts`

## 2026-07-17 - Case statuses (Cases.Status)

### Scope

- Added case statuses `'Na zaś' | 'W trakcie' | 'Zamknięta'` (`Setup.CaseStatus` / `MainSetup.CaseStatus`), analogous to milestone statuses.
- Backend: new `Cases.Status` column, status in Case model/CaseRepository, `statuses[]` filter in `CasesSearchParams`, `_fieldsToUpdate` support in `PUT /case/:id` (DB-only edits skip GD/Scrum and ProcessInstances reset), server-side status value validation in `CasesRouters`.
- Frontend: `CaseStatusSelector` in case/subcase modals (default `'Na zaś'`), `CaseStatusBadge`, inline status dropdown in TasksGlobal tree, status filter (funnel + popover) in `CaseSelectMenuElement` hiding `'Zamknięta'` by default.
- Wrote, but did not execute (pending explicit approval), migration `004_case_statuses.sql`.

### Impact

- DB: new `Cases.Status VARCHAR(30) NOT NULL DEFAULT 'Na zaś'` + backfill inheriting from milestone status (Zakończony/Archiwalny→Zamknięta, Nie rozpoczęty→Na zaś, W trakcie/NULL→W trakcie).
- ENV: none.
- Deploy: apply `src/contracts/milestones/cases/migrations/004_case_statuses.sql` on each target environment before/with backend deploy; frontend deploy after backend.

### Required Actions

- Apply migration 004 on development and production before rollout.
- Deploy backend and frontend together (case selector filters on `status` returned by `/cases`).

### Verification

- Backend `yarn build` (tsc) passes; frontend `tsc --noEmit` passes.
- After migration: `SHOW COLUMNS FROM Cases LIKE 'Status'` and a spot-check that cases under finished milestones have `Status='Zamknięta'`.

### Rollback

- `src/contracts/milestones/cases/migrations/004_case_statuses_down.sql` (drops the column) + revert code.

### Links

- `src/contracts/milestones/cases/migrations/004_case_statuses.sql`
- `src/contracts/milestones/cases/CaseRepository.ts`
- `C:/xampp/htdocs/envi/ENVI.ProjectSite/src/View/Modals/CommonFormComponents/CaseStatusFilter.tsx`

## 2026-07-17 - Invoice buyer (Nabywca FV) on our contracts + JST auto-fill/lock

### Scope

- Added optional `OurContractsData.InvoiceBuyerEntityId` (nullable FK -> `Entities(Id)`, `ON DELETE RESTRICT`) via migration `src/contracts/migrations/005_add_invoice_buyer_to_our_contracts.sql`. Server model/repo hydrate `ContractOur._invoiceBuyer` (new `LEFT JOIN Entities AS InvoiceBuyers` in the contract search query). Soft (log-only) buyer-consistency guard added in `InvoiceValidator.checkInvoiceBuyerConsistency`.
- Frontend (`ENVI.ProjectSite` master `4735e6e`): "Nabywca FV" selector on the our-contract form + auto-fill/lock of buyer (gmina) + receiver (Podmiot3 role 8 = Zamawiajacy) on a NEW invoice from a contract that carries the field.
- Deployed: server `main` `0befe1e` -> Heroku `erp-envi` v476; front `master` -> GitHub Pages.

### Impact

- DB: kylos `envikons_myEnvi` gained nullable `OurContractsData.InvoiceBuyerEntityId` + FK `FK_OurContractsData_InvoiceBuyerEntityId`. Additive only, zero backfill, zero data touched.
- ENV: none.
- Deploy: Heroku v476 (release gate `migrate verify` green — 005 applied, unrelated FIDman migration 004 intentionally NOT part of this commit and NOT applied to kylos). Front on Pages.

### Required Actions

- Migration 005 applied to kylos 2026-07-17 (backup-first) BEFORE server push — required ordering because the Heroku release gate blocks deploy on any pending migration in the deployed repo.
- Owner-tail (outside this change): set contract 871 `Nabywca FV = entity 459` in the UI; owner issues the first real invoice + KSeF send; then RO post-check (entity 459 + its 18 invoices byte-untouched, baseline SUM(Id)=94805; outbox 871 payload NIP `7871006601`; AQM model3 org 44/54 unchanged).

### Verification

- `migrate:list` on kylos: `pending=1 drift=0`, `005 APPLIED` (executionMillis=950); only unrelated FIDman `004` remains pending (not in deployed repo).
- Hard read-only smoke: deployed `ContractRepository.find([])` against kylos -> 793 contracts, new JOIN clean, 0 with `_invoiceBuyer` (pre-871-config).
- Heroku v476 web dyno `up`; Pages workflow `success`.
- RO baseline: entity 459 + 18 invoices unchanged (SUM(Id)=94805, Id 4425-6248); `OurContractsData.871.InvoiceBuyerEntityId = NULL`.

### Rollback

- Backup of `OurContractsData` before migration: `scratchpad/kylos-OurContractsData-pre005-20260717-073437.sql` (single-table mysqldump, restorable).
- Schema rollback (additive, safe): `src/contracts/migrations/005_add_invoice_buyer_to_our_contracts_down.sql` (DROP FK, DROP COLUMN) — only after reverting the app code that reads the column.

### Links

- `src/contracts/migrations/005_add_invoice_buyer_to_our_contracts.sql`
- `src/contracts/ContractRepository.ts`, `src/invoices/InvoiceValidator.ts`
- Plan/progress: `20_projects/Aplikacje/AQM.APP.01/plans/2026-07-16-psenvi-fv-nabywca-odbiorca-*.md` (SB vault)

## 2026-07-03 - Invoice Status ENUM: add "Odrzucona przez KSeF"

### Scope

- Added a persistent terminal-error status for invoices rejected by KSeF: backend `KsefController.checkStatusByInvoiceId` now writes `Invoices.Status = 'Odrzucona przez KSeF'` and `Invoices.KsefStatus = 'ERROR'` when KSeF returns a terminal error code (>=400, excluding 440 duplicate), instead of silently leaving the invoice stuck on "Wysłana do KSeF" forever.
- Wrote, but did not execute (pending explicit approval), the SQL migration widening the `Invoices.Status` ENUM to include the new value.

### Impact

- DB: `Invoices.Status` ENUM needs `'Odrzucona przez KSeF'` appended; without this migration, MariaDB (non-strict mode) silently truncates the write to `''` instead of erroring, which is exactly the bug this migration fixes (confirmed empirically on local dev DB `envi_16_06`, invoice Id 6283).
- ENV: none.
- Deploy: run migration `src/invoices/migrations/009_add_invoice_ksef_error_status.sql` on every target environment (dev, and production before/with backend deploy) before this backend code path can persist the new status correctly.

### Required Actions

- Apply `src/invoices/migrations/009_add_invoice_ksef_error_status.sql` on development and production before/with rollout.
- Any invoice rows already silently corrupted to `Status=''` by this bug (e.g. Invoices.Id 6283 on local dev) need a corrective re-check (click "Odśwież status") or manual UPDATE after the migration lands.

### Verification

- After migration: `SHOW COLUMNS FROM Invoices WHERE Field='Status'` should list `'Odrzucona przez KSeF'` in the enum.
- Re-trigger a KSeF rejection check on an affected invoice and confirm `Invoices.Status` persists as `'Odrzucona przez KSeF'` (not `''`) via direct DB read, and that the frontend badge/buttons reflect it after a full page reload (not just in-session).

### Rollback

- `ALTER TABLE invoices CHANGE Status Status ENUM('Na później','Do zrobienia','Zrobiona','Wysłana','Gotowa do wysłania KSeF','Wysłana do KSeF','Zapłacona','Wycofana','Do korekty') CHARACTER SET utf8 COLLATE utf8_polish_ci NOT NULL;` (matches migration `007_add_invoice_status.sql`) — only safe if no row currently holds the new value.

### Links

- `src/invoices/migrations/009_add_invoice_ksef_error_status.sql`
- `src/invoices/KSeF/KsefController.ts`
- `src/setup/Setup.ts`
- `C:/xampp/htdocs/envi/ENVI.ProjectSite/src/Erp/InvoicesList/InvoiceDetails/KsefSection.tsx`

## 2026-06-26 - SubCaseNumber for child cases

### Scope

- Added a dedicated `Cases.SubCaseNumber` column for local numbering of sub-cases.
- Updated case creation and read models so `Number` stays trigger-managed while display labels use `SubCaseNumber` for child cases.
- Wrote, but did not run, the SQL migration for the new column and unique `(ParentCaseId, SubCaseNumber)` index.

### Impact

- DB: new nullable `Cases.SubCaseNumber` column and unique index on `(ParentCaseId, SubCaseNumber)`.
- ENV: none.
- Deploy: backend code must land together with the DB migration.

### Required Actions

- Apply `src/contracts/milestones/cases/migrations/002_sub_case_number.sql` in the target database.
- Deploy the backend after the migration so new sub-cases store local numbering in `SubCaseNumber`.

### Verification

- `yarn -s tsc --noEmit`

### Rollback

- Drop the `SubCaseNumber` column and `uq_cases_parent_sub_case_number` index, then revert the backend changes.

### Links

- `src/contracts/milestones/cases/migrations/002_sub_case_number.sql`
- `src/contracts/milestones/cases/migrations/002_sub_case_number_down.sql`
- `documentation/team/features/sub-case-propagation.md`

## 2026-06-27 - AQM WS11 PS data remediation

### Scope

- Added six `Contracts_Entities` EMPLOYER associations for active TypeId=10 AQM contracts, then added Eko-Babice contract 497 -> entity 245, using `Invoices.ContractId/EntityId` as the authoritative source and validating each NIP with the WS10 O2 checksum rule.

### Impact

- DB: production PS ENVI data changed on `envi-konsulting.kylos.pl/envikons_myEnvi`; contracts 748, 772, 860, 1053, 1081, 1231, and 497 now have one EMPLOYER each.
- ENV: none.
- Deploy: no PS deploy. Frontend fix was pushed to ENVI.ProjectSite `master` (`4d4ea8b`) but not deployed here. `aqm:backfill --apply` was run after backup and fully reconciled.

### Required Actions

- M1 closed after owner decision: Eko-Babice is a closed contract and should use the customer from invoices, not a new active PS contract.
- Keep M3 prod AQM backfill owner-gated and backup-first.
- Do not run `aqm:backfill --apply` again until the 2026-06-27 apply output is reconciled; next session starts from outbox/AQM reads.
- During M3 final reconciliation, explicitly verify Eko-Babice AQM organization after apply: WS10 should match by NIP 1181462152 and link `legacy_entity_id` to PS `EntityId=245` (it was legacy id 29 before PS-master link).
- 2026-06-27 M3 final reconciliation complete and owner-acked; WS11 plan closed as `done`. Do not retry/apply unless a new, separate delta is approved.
- Frontend fix `_employers` is pushed to ENVI.ProjectSite `master` (`4d4ea8b`); deployment still needs separate GO before rollout.

### Verification

- Independent MCP read confirmed all six target contracts have `EmployerCount=1`.
- AQM TypeId=10 re-audit changed from 32 pushable / 58 without EMPLOYER to 38 pushable / 52 without EMPLOYER.
- `aqm:backfill` dry-run on `NODE_ENV=production` reported total 90, qualify 38, skipped 52, and wrote nothing; `AqmSyncOutbox` remained 32 SENT.
- 2026-06-27 repeated gate-check: PS still 90 TypeId=10, 38 pushable, 52 without EMPLOYER, `AqmSyncOutbox` 32 SENT; AQM prod still 33 `org_contracts` = 32 with `legacy_contract_id` + 1 native Eko-Babice.
- 2026-06-27 after adding 497 -> 245: MCP read confirmed contract 497 has EMPLOYER 245 and NIP 1181462152; re-audit is 39 pushable / 51 without EMPLOYER / 0 multiple / 90 total. `aqm:backfill` dry-run reported total 90, qualify 39, skipped 51, and wrote nothing; `AqmSyncOutbox` remained 32 SENT.
- 2026-06-27 Eko-Babice SELECT check: PS `Entities.Id=245` already has NIP 1181462152, contract 497 has three invoices with `EntityId=245`, and `Contracts_Entities` has 497 -> 245 EMPLOYER; AQM prod native `org_contracts.id=1` has organization NIP 1181462152. No PS DB update was needed.
- 2026-06-27 OurContract client validation check: frontend `_employers` selector now keeps array-shaped form state; AQM exact-one rule remains in Yup schema.
- 2026-06-27 WS10 code check: AQM ingest matches organization by `legacy_entity_id` first, then normalized NIP; for Eko-Babice, current AQM `legacy_entity_id=29` and PS payload `legacyEntityId=245` means the expected path is NIP match and relink to 245.
- 2026-06-27 M3 start: AQM prod backup created at `/var/backups/aqm/aqm_2026-06-27_105402.sql.gz`; `aqm:backfill --apply` on `NODE_ENV=production` reported total 90, qualify 39, skipped 51, newly enqueued 7, already enqueued/synced 32. Post-apply outbox/AQM reconciliation was not run yet.
- 2026-06-27 M3 monitoring: `AqmSyncOutbox` is 39 SENT / 0 PENDING / 0 FAILED; the seven new ContractIds 497, 748, 772, 860, 1053, 1081, 1231 are SENT with `LastError=NULL`.
- 2026-06-27 final reconciliation: PS TypeId=10 audit is 90 total / 39 pushable / 51 without EMPLOYER / 0 multiple; AQM prod read-only is 40 `org_contracts` total, 39 with `legacy_contract_id`, 1 native NULL, and no duplicate `legacy_contract_id`.
- 2026-06-27 set equality: the 39 PS pushable ContractIds exactly match the 39 AQM `org_contracts.legacy_contract_id` values.
- 2026-06-27 Eko-Babice post-apply check: AQM organization NIP 1181462152 has `legacy_entity_id=245`, no organization has `legacy_entity_id=29`, and AQM now has PS-master `legacy_contract_id=497` under that organization.
- 2026-06-27 WS11 closeout: SB plan/progress/activity-log closed; WS12 concurrency gate cleared for N1.

### Rollback

- Remove only the added `Contracts_Entities` rows for the listed ContractId/EntityId pairs if the owner asks to revert the remediation.

### Links

- `C:\Users\oram\ENVISecondBrain\20_projects\Aplikacje\AQM.APP.01\plans\2026-06-26-aqm3-ws11-backfill-reconciliation-progress.md`

## 2026-06-17 - Heroku OCR buildpack and scan fallback

### Scope

- Added a root `Aptfile` for Heroku OCR dependencies.
- Updated PDF text extraction so scanned documents can fall back to local OCR when `pdf-parse` does not extract enough text.

### Impact

- DB: none.
- ENV: none.
- Deploy: Heroku needs `heroku-buildpack-apt` before `heroku/nodejs` so `poppler-utils` and `tesseract-ocr` are available at runtime.

### Required Actions

- Add `heroku-buildpack-apt` as the first Heroku buildpack and keep the Node buildpack second.
- Verify a scanned PDF through the AI document analysis endpoint after deploy.

### Verification

- Typecheck should pass after the OCR fallback change.
- Scanned PDF uploads should now produce extracted text via OCR instead of returning an empty text payload.

### Rollback

- Remove the OCR buildpack, delete `Aptfile`, and revert the `ToolsAI` fallback if the OCR path causes regressions.

### Links

- `Aptfile`
- `src/tools/ToolsAI.ts`
- `documentation/team/operations/deployment-heroku.md`

## 2026-06-02 - Heroku release gate temporarily disabled

### Scope

- Removed the Heroku `release` command from `Procfile` to unblock production deploys.
- Recorded the operational pause because Heroku Common Runtime release dynos time out when connecting to `envi-konsulting.kylos.pl:3306`.

### Impact

- DB: none.
- ENV: none.
- Deploy: Heroku no longer runs `yarn node build/scripts/migrate.js verify` during release; deploys advance directly to the `web` process.

### Required Actions

- Keep migration verification as an operator-run step until DB connectivity from Heroku is fixed.
- Re-enable the `release` gate after Heroku can reach the production DB reliably.

### Verification

- Heroku releases `v416`, `v417`, and `v418` failed in release phase with `connect ETIMEDOUT` for `envi-konsulting.kylos.pl/envikons_myEnvi`.
- Local connectivity to `envi-konsulting.kylos.pl:3306` succeeds, which points to a Heroku-to-DB network path issue.

### Rollback

- Restore `release: yarn node build/scripts/migrate.js verify` in `Procfile` after DB connectivity from Heroku is confirmed.

### Links

- `Procfile`
- `documentation/team/operations/deployment-heroku.md`

## 2026-05-09 - SchemaMigrations runner and Heroku verify gate

### Scope

- Added a shared TypeScript SQL migration runner at `src/scripts/migrate.ts` with `list`, `verify`, `apply`, and `baseline` modes.
- Added DB-backed migration tracking through `SchemaMigrations` and wired package scripts plus Heroku `release` verify gate.
- Updated migration and deployment runbooks for baseline-first rollout.

### Impact

- DB: each target database now needs `SchemaMigrations`; it is created automatically by the runner.
- ENV: none.
- Deploy: baseline historical migrations on each environment, run `yarn migrate:verify`, then rely on the Heroku release gate.

### Required Actions

- Manually confirm historical schema state on development and production.
- Run `yarn migrate:baseline` once per environment where historical migrations are already present but untracked.
- Run `yarn migrate:verify` after baseline and before subsequent deploys.

### Verification

- Targeted Jest tests for the runner passed.
- `yarn build` passed and emits `build/scripts/migrate.js` for Heroku release usage.

### Rollback

- Remove the Heroku release gate only if rollout must be paused.
- Keep `SchemaMigrations` as audit state unless a deliberate rollback plan for migration tracking is approved.

### Links

- `src/scripts/migrate.ts`
- `documentation/team/runbooks/db-migration-execution.md`
- `documentation/team/operations/deployment-heroku.md`

## 2026-04-08 - Invoice KSeF correction type persisted in DB

### Scope

- Added persistent optional field `KsefCorrectionType` on `Invoices` (values `1|2|3|null`) to replace browser local storage for correction type selection.
- Updated backend invoice model/repository and KSeF correction XML generation to treat `TypKorekty` as optional (no implicit default).
- Updated frontend correction/KSeF views to save correction type through API and read it from invoice data.

### Impact

- DB: new nullable column `Invoices.KsefCorrectionType` via migration.
- ENV: none.
- Deploy: run migration `src/invoices/migrations/006_add_invoice_ksef_correction_type.sql` before rollout.

### Required Actions

- Apply migration on each environment before deploying backend/frontend code.
- Verify correction flow: select type, refresh page, ensure value persists and is used in XML preview/send.

### Verification

- Backend and frontend builds pass after change.
- XML preview for correction shows full KSeF wording and supports missing type (optional field).

### Rollback

- Revert code and keep column unused; or drop `KsefCorrectionType` column if full rollback is required.

### Links

- `src/invoices/migrations/006_add_invoice_ksef_correction_type.sql`
- `src/invoices/KSeF/KsefXmlBuilder.ts`
- `src/invoices/KSeF/KsefController.ts`
- `C:/xampp/htdocs/envi/ENVI.ProjectSite/src/Erp/InvoicesList/InvoiceDetails/KsefSection.tsx`

## 2026-04-01 - Invoice multi-Podmiot3 with per-entry role (KSeF FA(3))

### Scope

- Added support for many `Podmiot3` entries per invoice with independent role selection (roles 1-10).
- Added backend persistence table `InvoiceThirdParties` and list-based mapping in invoice read/write flow.
- Updated KSeF validator and XML builder to emit many `Podmiot3` blocks and validate role constraints for JST/GV (`8` / `10`).
- Updated frontend invoice modal/details to manage and display multiple `Podmiot3` records.

### Impact

- DB: new table `InvoiceThirdParties` with migration and one-time backfill from legacy invoice columns.
- ENV: none.
- Deploy: run migration `src/invoices/migrations/005_create_invoice_third_parties_table.sql` before backend/frontend rollout.

### Required Actions

- Apply migration on all target environments before deployment.
- Verify add/edit invoice flow for multiple `Podmiot3` entries and KSeF XML generation with repeated `Podmiot3` sections.

### Verification

- Backend targeted tests updated and passing for KSeF `Podmiot3` validator/builder scenarios.
- Frontend build passes with dynamic `Podmiot3` list UI and role selectors.

### Rollback

- Revert application code; if full rollback is needed, archive/drop `InvoiceThirdParties` after data backup.

### Links

- `src/invoices/migrations/005_create_invoice_third_parties_table.sql`
- `src/invoices/KSeF/KsefXmlBuilder.ts`
- `src/invoices/KSeF/InvoiceKsefValidator.ts`
- `C:/xampp/htdocs/envi/ENVI.ProjectSite/src/Erp/InvoicesList/Modals/InvoiceModalBody.tsx`

## 2026-04-01 - Invoice JST/GV flags for KSeF payload

### Scope

- Added invoice-level flags `IsJstSubordinate` and `IsGvMember` to control KSeF `Podmiot2/JST` and `Podmiot2/GV` values.
- Updated invoice model/repository typing and KSeF XML builder mapping (`true -> 1`, `false -> 2`).
- Added frontend checkboxes in invoice add/edit modal with defaults: JST `false`, GV `true`.

### Impact

- DB: new columns in `Invoices`: `IsJstSubordinate` (default `0`) and `IsGvMember` (default `1`).
- ENV: none.
- Deploy: run migration `src/invoices/migrations/002_add_invoice_jst_gv_flags.sql` before deploying backend/frontend changes.

### Required Actions

- Apply migration on all target environments before rollout.
- Verify add/edit invoice flows persist both flags and that KSeF XML contains expected `JST/GV` values.

### Verification

- Backend unit test suite `src/invoices/KSeF/__tests__/KsefXmlBuilder.test.ts` covers explicit and default JST/GV mapping, including correction XML path.
- Frontend production build passes with new modal fields.

### Rollback

- Revert application code and drop columns `IsJstSubordinate`, `IsGvMember` if full rollback is required.

### Links

- `src/invoices/migrations/002_add_invoice_jst_gv_flags.sql`
- `src/invoices/KSeF/KsefXmlBuilder.ts`
- `C:/xampp/htdocs/envi/ENVI.ProjectSite/src/Erp/InvoicesList/Modals/InvoiceModalBody.tsx`

## 2026-03-18 - Runtime bug backlog and bugfix automation scaffold

### Scope

- Added `BugEvents` runtime capture flow with deduplication by fingerprint, per-fingerprint rate limiting, and circuit-breaker persistence behavior.
- Added optional `/client-error` ingest endpoint and CLI scripts: `bugfix:scan`, `bugfix:run`, `bugfix:sync-github`.
- Added admin read model endpoint `/admin/bug-events`, daily inbox generation, and retention archiving automation.
- Added SQL migration for `BugEvents` and `BugEventsArchive` tables.

### Impact

- DB: new tables `BugEvents` and `BugEventsArchive` (migration `src/bugEvents/migrations/001_create_bug_events.sql`).
- ENV: added `BUG_GITHUB_SYNC_ENABLED`, `BUG_GITHUB_REPO`, `BUG_GITHUB_TOKEN`, `BUG_ERROR_MAIL_CRITICAL_ONLY`, `BUG_CLIENT_ERROR_ENABLED`, `BUG_CLIENT_ERROR_SECRET`, `TRUST_PROXY`, `BUG_ADMIN_READ_MODEL_ENABLED`, `BUG_ADMIN_READ_MODEL_SECRET`, `BUGFIX_DAILY_INBOX_*`, `BUGFIX_RETENTION_*`.
- Deploy: run migration before deploying capture-enabled backend; configure env keys before enabling GitHub sync.

### Required Actions

- Apply the BugEvents migration on development and production databases.
- Keep `BUG_GITHUB_SYNC_ENABLED=false` until repository/app credentials are verified.

### Verification

- Unit tests cover fingerprint stability, per-fingerprint rate-limit buffering/replay, and circuit-breaker behavior.
- `yarn bugfix:scan` and `yarn bugfix:run` produce bug context data for local AI sessions.

### Rollback

- Disable capture-dependent workflows, set `BUG_GITHUB_SYNC_ENABLED=false`, and rollback by dropping `BugEventsArchive` then `BugEvents`.

### Links

- `src/bugEvents/migrations/001_create_bug_events.sql`
- `src/scripts/bugfix-scan.ts`
- `src/scripts/bugfix-run.ts`

## 2026-03-13 - Milestones date nullability

### Scope

- Set `Milestones.StartDate` and `Milestones.EndDate` to nullable via a dedicated module migration.
- Added safe verification and execution helpers for local and Kylos rollout.

### Impact

- DB: `Milestones.StartDate/EndDate` now allow `NULL`; column type remains `DATE`.
- ENV: none.
- Deploy: apply the migration in `development` and `production` before deploying code that writes nullable dates; restart backend after rollout.

### Required Actions

- Run the milestones nullability verification and migration scripts in both target environments.
- Run targeted milestone tests after the DB change.

### Verification

- Local `localhost/envikons_myEnvi` and Kylos `envi-konsulting.kylos.pl/envikons_myEnvi` both changed from `nullable=NO` to `nullable=YES`.
- Targeted milestone tests passed.

### Rollback

- Revert nullability with:
    - `ALTER TABLE Milestones MODIFY COLUMN StartDate DATE NOT NULL;`
    - `ALTER TABLE Milestones MODIFY COLUMN EndDate DATE NOT NULL;`

### Links

- `tmp/verify-milestones-dates-nullability.ts`
- `tmp/run-milestones-dates-nullability-migration.ts`

## 2026-03-04 - KSeF FA(3): sentDate/issueDate mapping, payment term and seller bank account

### Scope

- Extended KSeF sales XML mapping with sent date, sale date, payment term, and seller bank account fields.
- Improved purchase-invoice parsing and sync response details.

### Impact

- DB: none.
- ENV: added `KSEF_SELLER_BANK_ACCOUNT` and `KSEF_SELLER_BANK_NAME`; `.env.example` updated.
- Deploy: configure new KSeF seller bank env vars before rollout and restart backend.

### Required Actions

- Set new KSeF seller bank env vars in target environments.
- Run targeted tests and `yarn build`.

### Verification

- Sales XML now includes the new payment and bank-account fields.
- Cost invoice sync/list exposes `saleDate` and `dueDate`.
- Sync response includes failed-invoice counts and `errorDetails`.

### Rollback

- Revert KSeF XML builder/parser changes and remove the new deployment env keys if rollout is reverted.

### Links

- `.env.example`

## 2026-02-22 - Contract Meeting Notes missing GdDocument columns (local dev fix)

### Scope

- Added missing `GdDocumentId` and `GdDocumentUrl` columns plus index to `ContractMeetingNotes`.
- Updated migration runner and verification scripts to cover the new columns.

### Impact

- DB: `ContractMeetingNotes` gained `GdDocumentId`, `GdDocumentUrl`, and index `idx_contractmeetingnotes_gddocumentid`.
- ENV: none.
- Deploy: apply migration `002_add_contract_meeting_notes_gd_document_columns.sql` before deploying code that writes these fields.

### Required Actions

- Run the Contract Meeting Notes migration and post-check on the target DB.
- Run targeted Contract Meeting Notes tests.

### Verification

- Pre-check showed the columns missing; post-check confirmed both columns and the index.
- Targeted test suites passed.

### Rollback

- Drop index `idx_contractmeetingnotes_gddocumentid` and remove `GdDocumentUrl` / `GdDocumentId` if rollback is needed.

### Links

- `src/contractMeetingNotes/migrations/002_add_contract_meeting_notes_gd_document_columns.sql`
- `tmp/run-contract-meeting-notes-migration.ts`
- `tmp/verify-contract-meeting-notes-migration.ts`

## Archive Index

- `2026-Q1`: `documentation/team/operations/post-change-checklist-archive/2026-Q1.md`

## 2026-09-15 - LIC-0 local encryption preparation

- ENV: new SOFTWARE_LICENSE_ENCRYPTION_KEY contract; separate generated 32-byte secrets for local/production. Production backup decision D-LIC-4 remains required before rollout.
- DB/deploy: none. No production configuration changed; standalone module is not yet connected to routes.
- Verification: 18 focused tests passed; full TypeScript check passed (yarn tsc --noEmit). Local development secret configured without displaying its value. Bounded fallback review: no blocking findings.

## 2026-09-15 - LIC-1 local license table

### Scope

- Local checkpoint only; migration `src/Admin/SoftwareLicenses/migrations/001_create_software_licenses.sql` applied on development `127.0.0.1/envi_16_06`. No production, commit or push.

### Impact

- DB: new empty table, verified via information_schema. ENV: unchanged. Deploy: none.
- Owner decisions: license pack D-LIC-6/7/8 in ENVI-Kanon; production secret backup D-LIC-4 remains a LIC-5 gate only.

### Required Actions

- Before LIC-2, re-read live constraints and preserve existing changes. Validate integer counts, text lengths, decimal precision and dates in the API: this local DB uses non-strict SQL mode and can coerce inputs.
- Global migration gate is NOT green: 63 pre-existing pending receipts and checksum drift in invoice migration 011. Do not bulk apply or baseline them as part of licensing.
- Standard list fails in local mysql2 prepared execute (undefined.length). LIC-1 used canonical migration functions scoped to the single migration, with query parameter binding; no runner source changes.
- PR checklist: DB action and rollback documented; env/Heroku/frontend/build changes N/A for LIC-1. Production apply belongs to LIC-5.

### Verification

- Real local up/down/up and 13 evidence checks PASS; independent fresh read: 19 columns, 5 CHECK constraints plus PK, InnoDB, 0 rows, scoped migration verify PASS. Other table columns and migration receipts unchanged.
- 18 cipher tests PASS; full `yarn tsc --noEmit` PASS after model addition; diff check PASS. Bounded fallback review APPROVE, one pass, no blocking findings; native review unavailable. No UI change.
- Evidence: `tmp/lic1/evidence.json`, reproducible local harness `tmp/lic1/run.cjs` (refuses existing table). Vault copy: `20_projects/Aplikacje/PS.APP.01/plans/2026-09-15-lic1-db-evidence.json`.
- Test harness reads dates as strings: an older invoice receipt has an invalid date, so JS Date deep equality gave a false failure. Existing receipt retained unchanged.

### Rollback

- `001_create_software_licenses_down.sql` destroys license records; back up first once populated. After successful DROP remove only the receipt for the corresponding forward migration, then up may be reapplied. Tested here exclusively on the new empty local table.

## 2026-09-15 - LIC-2 local CRUD verification

### Scope

- Local-only checkpoint; no production configuration, migration, commit or push. Frontend/UI belongs to LIC-4.

### Impact

- DB: synthetic local CRUD tests on development `127.0.0.1/envi_16_06`; final table empty, AUTO_INCREMENT advanced. No schema or migration receipt changes. ENV: unchanged.
- Deploy: not authorized here. Migration 001 and production encryption configuration must precede application rollout; D-LIC-4 remains the LIC-5 gate. Global migration gate remains red (63 earlier pending, invoice 011 checksum drift); no bulk apply/baseline.

### Required Actions

- Continue LIC-3 only from the current licensing plan. Preserve uncommitted LIC-0/1/2 work. Future release must retain coverage for secret-free diagnostics and responses.
- PR checklist: DB/local actions documented; env change, new migration, Heroku release and frontend build N/A in this checkpoint. No PR created.

### Verification

- 124 tests / 4 suites PASS; full `yarn tsc --noEmit` PASS; `git diff --check` PASS. 13 local HTTP/DB check groups PASS, including both roles, optional-value edits, concurrent updates and rollback after injected failure.
- Fresh separate-process read-only verification PASS: 19 columns, 6 constraints, no rows, LIC-1 checksum matches; earlier cipher/migration/env files unchanged. Evidence in `tmp/lic2/evidence.json`, `tests.json`, `verify.json`; dated copies and full handoff in the ENVI-Kanon licensing pack.
- Bounded fallback review APPROVE, 2 passes; fixed malformed update body acceptance and added regression. Native review unavailable. `yarn check:cycles` still reports 8 earlier unrelated cycles. Local prettier command absent; no dependency installed.
- Scope limit: real local DB and module HTTP routes, with synthetic session and OAuth initialization stub; no live Google/Mongo/mail or UI verification claimed.

### Rollback

- Code-only scoped revert of LIC-2 if needed; preserve LIC-0/1 work and migration data. Do not use repository-wide reset or the LIC-1 destructive harness on a populated table.

## 2026-09-15 - LIC-3 local audited key access

### Scope

- Local checkpoint only, D-LIC-5 default (durable audit table) selected from the licensing plan. No production, frontend, commit or push.

### Impact

- DB: migration `src/Admin/SoftwareLicenses/migrations/002_create_software_license_key_events.sql` verified on development `127.0.0.1/envi_16_06`. Existing schema and migration receipts preserved; synthetic tests cleaned up. License and audit tables empty after tests; AUTO_INCREMENT advanced.
- ENV: unchanged. Deploy: apply 001/002 and configure production encryption before enabling the backend. D-LIC-4 blocks LIC-5 only; global migration gate still has 63 prior pending and invoice 011 drift, not repaired here.

### Required Actions

- Continue LIC-4 from the licensing handoff. Manager menu access remains required; secret backup location remains an owner decision before production.
- PR checklist: local DB action and rollout order documented; env/frontend/release changes N/A here. No PR created.

### Verification

- 147 tests / 5 suites PASS, full typecheck PASS after correcting optional session access. 12 real local LIC-3 HTTP/DB groups and all 13 LIC-2 regression groups PASS. No Google/Mongo login or UI verification claimed.
- Bounded fallback review APPROVE (native review unavailable), one pass, no blocking findings. Fresh verification and hashes: `tmp/lic3/verify.json`; DB/audit evidence: `tmp/lic3/migration.json`, `tmp/lic3/evidence.json`. Scoped 001/002 checks and prior file preservation included.
- Audit records confirm server authorization to disclose; network delivery cannot be proven atomically with DB commit. Failure after commit can leave an event without client receipt.

### Rollback

- Roll back application code while retaining audit history. `002_create_software_license_key_events_down.sql` deletes evidence: archive/back up before any populated-table rollback. Not executed on this local final table; no need to discard audit data on application rollback.

## 2026-09-15 - LIC-4 local UI acceptance

- Scope: licensing checkpoint LIC-4 only; no production, commit or push. Frontend build is local, not a deployment.
- DB/ENV: no changes; owner explicitly selected existing development `127.0.0.1/envi_16_06` instead of refresh (D-LIC-9). The runbook source `.env` points locally and no refresh dump was available. No restore/global apply/baseline; applied 001/002 unchanged.
- Verification: backend 147 tests/5 suites and full typecheck PASS; frontend full suite 590 PASS before the final StrictMode correction, final focused 28 PASS, final full build PASS. Real HTTP/DB regressions LIC-2 13 groups and LIC-3 12 groups PASS.
- UI: 11 real browser checks PASS with existing dev login and local Mongo sessions for ADMIN/ENVI_MANAGER; desktop 1280/1920 and mobile 390 px, no overflow, parent row actions aligned. Local screenshots/DOM retained in frontend `tmp/lic4/`. Google OAuth not tested.
- Review: bounded fallback diff review APPROVE, 2 passes; fixed duplicate audit caused by effect replay in React StrictMode. Native review not exposed. Automatic approval review initially rejected possible secret caching; response allowlisting resolved that concern before file creation.
- Fresh SELECT-only verification: schema/ledger unchanged, 001/002 checksums match; 0 licenses/0 events after synthetic cleanup, 19 previous backend files unchanged. Counters increased. Evidence: `tmp/lic4/independent-verify.json` and dated vault copy.
- Remaining gates: production requires D-LIC-4 / G-LIC-1; global ledger still has 63 old pending and invoice 011 drift. Earlier 8 dependency cycles were not changed or rechecked in this frontend-only checkpoint.
- Rollout/rollback: coordinate backend LIC-0–3 prerequisites before frontend release; retain audit on application rollback. Revert only reviewed frontend changes if needed, preserve earlier work. No new migration or environment key; PR checklist DB/ENV/deploy requirements recorded, publication out of scope.

## 2026-09-16 - LIC-4A local Google Drive link

- Scope: local pre-release extension requested by owner; no production, commit or push in this checkpoint.
- DB: additive migration `003_add_software_license_google_drive_url.sql` applied and verified on development `127.0.0.1/envi_16_06`; 001/002/003 receipts match. Existing local data preserved and synthetic row removed. ENV unchanged.
- Verification: backend 144 focused tests and typecheck PASS; frontend 32 focused tests, TypeScript/webpack and artifact copy PASS; real UI/DB add, conditional action, clear and roundtrip PASS. Bounded fallback review APPROVE.
- Release: production order is now 001 -> 002 -> 003 before backend and frontend. Global verify still hits the known mysql2 `execute` failure locally; no global apply/baseline was run.
- Rollback: application rollback may retain the nullable column. The 003 down migration removes saved links and requires backup once populated.

## 2026-10-11 - SIG wydanie ofert, umow i kolejnych podpisow

- Jawne GO wlasciciela w czacie: „zrob wydanie”. Zakres tylko SIG, izolowane commity na origin/main; lokalne SPR i CORS poza wydaniem. NODE_ENV=production, envi-konsulting.kylos.pl/envikons_myEnvi.
- Backup przed 004/005: C:/Users/oram/.envi/release-backups/sig-20261011/signing-pre004005.sql, 34846 bytes, odczyt identyczny; SigningJobs, SigningJobFiles, PersonSigningCertificates, DocumentSignatures, SchemaMigrations. Backup git: backend-pre-release.bundle; poprzedni Heroku v619 (c8f11569).
- Live precheck: dokladnie 004_signing_offer_source i 005_signing_contract_source pending, drift0. Apply w tej kolejnosci 09:17:46 UTC; verify85/pending0/drift0 PASS. Niezalezny information_schema: kolumny/FK/indexy/CHECK, enum OFFER_DOCUMENT oraz nullable LetterId potwierdzone.
- Build PASS; targeted Signing/Sessions 22 suites680 tests PASS (30s timeout; w pierwszym przebiegu jeden timeout5s przy generowaniu certow, izolowany rerun45/45 PASS). Review fallback scoped APPROVE, brak P0/P1; FE komunikat o pozostawionym pliku poprawiony z regression.
- ENV bez nowych kluczy. Frontend wspolne okno, podpis ofert/umow, wskazanie miejsca grafiki per plik. Frontend145 tests PASS, build PASS przed finalna poprawka; finalny build i Pages/deploy readback sa bramkami publikacji.
- Rollback: frontend potem backend do poprzednich wersji; addytywny schemat moze pozostac. Nie uruchamiac down na uzupelnionych danych bez nowego backupu; down usuwa rejestry ofert/umow. Snapshot SQL przywraca tylko tabele z chwili przed migracja i nie nadaje sie do nadpisania pozniejszych podpisow bez pojednania danych.
- PR checklist: DB/env/deploy documented; env keys N/A; Heroku config unchanged; local Yarn build/migration actions completed; SQL004/005 apply+verify completed; migration gate unchanged; FE Pages owned by separate repository. No PR created.
- Final release readback 2026-10-11: backend origin/main1a350f346381e71d2f57d32baa39bbf7b7f738de, Heroku620 succeeded, web up620. Frontend origin/master5cd943fe2896d113e94ca53b1e5e641ffecc152b, Pages run38128258127 success09:25:52UTC, final145 tests and build PASS.
- Production read-only smoke: unknown program token404, unauth source routes401; Heroku native renderer run.5409 exit0 PDF->PNG1100x1556/9790bytes Node24.15.0. information_schema finalFK/index/CHECK and columns PASS. Logged-in UI/card/installer acceptance remains unverified; no new signature/Drive write in this release session.

## 2026-10-11 - SIG: poprawka auto-grafiki oferty wlasnej, lokalnie bez wydania

- Osobne GO przed produkcja; backend tylko z C:/Users/oram/ps-sig-release, front bez zmian. Brak migracji, zmiennych ENV i nowych zaleznosci. Produkcja pozostaje v620.
- Build PASS; BE686/686 + final targeted63/63, FE158/158; review fallback APPROVE (1 pass); swiezy podglad Bolkow z opcjonalna grafika bez kolizji, bez nowego podpisu/zapisu. Przed wydaniem backup-first i standardowe gate; po nim podglad tej oferty bez PIN. Rollback: wycofanie samej poprawki backendu.
- GO wlasciciela 2026-10-11: tylko ta poprawka backendu. Pre-release: git bundle backend-pre.bundle w C:/Users/oram/.envi/release-backups/sig-own-offer-20261011 zweryfikowany; baseline Heroku620 / 1a350f34, origin/main zgodny, jeden lokalny commit tylko dokumentacji odczytu wydania. Swiezy build i Jest687/687 (22 suites) PASS; produkcyjny verify85/pending0/drift0 PASS. Review-gate fallback final diff APPROVE, bez uwag; brak zmian od poprzedniego review kodu. PR checklist: dokumentacja aktualna, ENV/config vars/zaleznosci/migracje/gate bez zmian, front i Pages bez wdrozenia. Rollback do v620; backup SQL niepotrzebny, nie zmieniamy danych/schematu.

## 2026-10-11 — SPR-L: jednorazowe przeniesienie pism za umową

- Po przeniesieniu umowy inżyniera uruchomić osobno dla jej Id: `yarn letters:move-contract --contractId=123 --sourceProject=P1 --limit=5`; po ocenie raportu `yarn letters:move-contract:apply --contractId=123 --sourceProject=P1 --limit=5`. Opcjonalny `--sourceProject=<OurId>` podaje kod starego projektu: w obu trybach grupa (a) wypisuje wyłącznie odczytane pisma z tego projektu bez jakiegokolwiek powiązania Letters_Cases i bez OfferId, pozostawiając je bez zmian. Nieznany kod przerywa przed zapisami; bez argumentu liczba grupy (a) pozostaje nieustalona. Już przepięte pisma są wypisywane, bez sprawdzania położenia ich plików. Limit służy tylko do pilotażu: pominięte (d) i pisma z błędem pozostają na początku kolejki, dlatego pełny przebieg uruchomić bez limitu. Wpisy Yarn używają development; komendy produkcyjne są w nagłówku `src/scripts/move-contract-letters.ts`. Skontrolować cel DB wypisywany przez loadEnv oraz projekt docelowy w raporcie.
- Podgląd odczytuje metadane Dysku (`parents`, `trashed`) i pokazuje te same grupy co wykonanie. `IN_SOURCE`: przeniesienie usuwa wyłącznie rodzica `Projects.LettersGdFolderId` bieżącego projektu pisma; `IN_TARGET`: tylko baza (wznowienie); brak identyfikatora Dysku: tylko baza. Inni rodzice, brak źródłowej Korespondencji, brak rodziców, kosz lub błąd odczytu/dostępu: pominięte (d), bez zapisów Dysku i bazy. Flaga `--no-drive-check` pomija odczyt Dysku wyłącznie w podglądzie, jawnie oznacza niezweryfikowane pisma; z `--apply` jest błędem. Raport kończy się liczbowym podsumowaniem.
- Zapis najpierw przenosi element Dysku, potem zmienia wyłącznie `Letters.ProjectId`, pod warunkiem zgodności poprzedniego ProjectId z planem. Zero zmienionych wierszy jest błędem pisma. Błąd bazy po udanym ruchu pozostawia element w folderze docelowym; ponowienie dokańcza bazę po ponownym sprawdzeniu położenia. Brak docelowego `Projects.LettersGdFolderId` przy pismach z Dyskiem przerywa przed zapisami (poza podglądem `--no-drive-check`). Uruchamiać bez równoległego przenoszenia umów, edycji powiązań pism i porządkowania Dysku; zachować raport i kopię danych przed wykonaniem.
- Weryfikacja: 48 testów w dwóch plikach SPR-L: tests=48/pass=48/fail=0/skipped=0; łącznie ze wskazanymi testami projektów tests=65/pass=65/fail=0/skipped=0 (atrapy DB/Drive), typecheck PASS, bez uruchomienia skryptu, migracji i dostępu do rzeczywistej DB/Drive. Pełna suita pominięta. Lokalny Node 24.19.0 poza zakresem engines; kontrole przez Yarn z `--ignore-engines`.
- PR checklist: wpływ na dane i wymagane działania opisane tutaj; nowe env, migracje, Heroku, frontend i GitHub Pages — nie dotyczą. `.env.example` i szablon PR bez zmian; PR/commit/push poza zakresem. Cofnięcie wykonanych przenosin wymaga indywidualnego przywrócenia rodzica Dysku i poprzedniego ProjectId z zachowanego raportu/kopii danych.

## 2026-10-21 - ENVI Podpis D4: osobny projekt OAuth, przygotowanie

- Owner zatwierdzil osobny Desktop OAuth / Internal / drive i wskazal system@envi.com.pl. Po logowaniu utworzono ENVI Podpis (envi-podpis, 618971825086) w organizacji envi.com.pl; sukces odczytany w konsoli. Bez credentiali PS i bez zmian istniejacych projektow SB/agent.
- Formularz OAuth przygotowany, ale niezapisany: czeka akceptacja Google API Services User Data Policy. Klient OAuth i Drive API jeszcze nieskonfigurowane. Brak tokenow/dostepu do dokumentow, wdrozenia, instalacji, backendu/DB i nowych kluczy ENV. D4 OPEN; brak nowego kodu do testow/review, brak commitu/pusha. Nie usuwac projektu bez sprawdzenia jego aktualnej zawartosci i osobnej zgody ownera.


## 2026-10-22 - ENVI Podpis D4: lokalna paczka do odbioru logowania Google

- Wersja 1.2.0.0 zbudowana do przeglądu obok aktywnej 1.1.0.0; bez podmiany aktywnej instalacji, assets i publikacji. Próba prawdziwego logowania pozostaje osobistym odbiorem właściciela. Procedura lokalna: `desktop/envi-podpis/README.md`, sekcja Konto Google.
- Osobny projekt Google `envi-podpis`, Internal i zatwierdzony zakres `drive`; 2026-10-22 włączono Drive API na koncie system@envi.com.pl i odczytano stan Włączono. Bez odczytu rzeczywistego JSON-a, credentiali PS i bez dostępu do dokumentów. Nie mylić zgody na zasady Google z osobistą zgodą na dostęp aplikacji.
- DB/backend/migracje/ENV/Heroku/frontend/Pages: bez zmian. `.env.example` nie wymaga zmiany. Testy OAuth są syntetyczne, regresje lokalnego/PS podpisu korzystają z kluczy programowych. Bez karty/PIN, commitu, pusha i wdrożenia. Checklist PR przejrzany, PR nie utworzono. Dowody odbioru i ograniczenia: pack desktop w SB, D4.
- Uzupelnienie D4 2026-10-22: po jawnej zgodzie ownera zapisano deklaracje drive; potwierdzono wiersz drive i komunikat Google o zapisaniu zmian. Automatyczna odmowa przed ta zgoda pozostaje w historii SB. Osobiste logowanie nadal oczekuje na odbior.

- Odbior D4 2026-10-22: CLOSED po osobistym logowaniu ownera; zrzut programu potwierdza Zalogowano i zaszyfrowany zapis zgody. Wczesniejszy stan oczekiwania na logowanie jest historyczny. Niezalezny odczyt hashy przejrzanego kodu i zachowanych raportow PASS; bez zmian kodu i bez ponawiania buildow. Aktywna instalacja/skrot nadal 1.1.0.0, paczka D4 1.2.0.0 nie instalowana. Bez publikacji, DB/ENV/backendu, karty, pusha i D5. Dowod: lokalny envi-podpis-d4-proof/owner-login-acceptance-2026-10-22.txt; bez odczytu magazynu tokenow.
## 2026-10-22 - ENVI Podpis: drobna poprawka okna Konto Google

- Osobna paczka 1.2.1.0 tylko do odbioru; zastana aktywna 1.1.0.0 i skrot pulpitu pozostaja bez podmiany. D4 pozostaje CLOSED po osobistym odbiorze; konfiguracji Google nie powtarzano. Dokladny build i dowody: progress packa desktop w SB.
- Weryfikacja na syntetycznych danych i rzeczywistym oknie WinForms; bez odczytu rzeczywistego JSON-a/tokenow, karty/PIN i plikow Drive. Bez tworzenia kolejnego skrotu i bez testowej instalacji. DB/ENV/migracje/backend/frontend/Heroku/Pages bez zmian; .env.example bez zmian. D5, publikacja, commit/push poza zakresem; podmiana tylko po GO ownera na dokladny build.
- GO i instalacja 2026-10-22: owner zatwierdzil dokladny DTseAd (SHA256 290DB0148AFBB8A79566BF9A21F2012CF0B9B1598BAE810AB7447D60F995A381). Instalacja /silent exit 0; niezaleznie aktywna 1.2.1.0, 2390 plikow / 0 roznic, poprzednia 1.1 zachowana, jeden istniejacy skrot i protokol zgodne. To zastepuje powyzszy stan oczekiwania na GO. Bez publikacji w PS, karty, odczytu danych konta, DB/ENV i pusha. Instrukcja uzytkownika w wiki PS ENVI; dowod lokalny envi-podpis-account-fix-proof/installed-acceptance.json.

### 2026-11-03 - ENVI Podpis 1.4.1 local installation

- Owner approved the exact 1.4.1 installer (SHA256 4EED659B20831DC7EF44C739258BD390BE2573929CBDE315E39C663E8C74B468). Exit 0; active 1.4.1 and previous 1.4.0 each verified against their 3552-file manifest; shortcut and PS protocol verified. Older 1.3.1 retained separately under `C:/Users/oram/envi-podpis-fix-20261103/backup-1.3.1` and verified. Evidence: `C:/Users/oram/envi-podpis-fix-20261103/installed-acceptance-20261103.json`.
- Local installation only. No production deploy, DB or environment changes, real-card signature, or email sent.

### 2026-11-04 - ENVI Podpis 1.4.2 local installation

- Owner approved installer-rfVMz3, SHA256 17B8ADAD1B27149262E833F2DBC079524E0C423E906E87758237A9F656935022. Installer exit 0. Active 1.4.2 and retained previous 1.4.1: each 3552 payload files verified, zero differences. Previous EXE and manifest match the pre-install snapshot; desktop shortcut and PS protocol verified. Evidence: `C:/Users/oram/envi-podpis-fix-20261104/installed-acceptance.json`.
- Exactly two owner-selected stale entries archived locally with signed bytes retained; pending queue empty. No publication, DB/env change, real-card signing or email sent.

## 2026-11-04 - AI pism/ofert: odizolowana poprawka modelu, przygotowanie

- Przygotowano osobny worktree od origin/main 41fe843; glowny checkout z oczekujacymi zmianami pozostawiono bez edycji. Wybrano GPT-6 Luna na podstawie aktualnej dokumentacji OpenAI, zamiast kolejnego modelu z ogloszonym wycofaniem. Procedura wydania i warunki odbioru: `documentation/team/runbooks/ai-document-model-hotfix.md`.
- Testy lokalne z atrapa OpenAI: 5/5 PASS. Brak dowodu jakosci/dostepnosci rzeczywistego API; przed wydaniem wymagane sprawdzenie konfiguracji OPENAI_MODEL i proba syntetycznego dokumentu przez oba formularze. Nie odczytywano sekretow ani konfiguracji produkcyjnej.
- DB/migracje/env/dependencies/frontend/Pages: bez zmian; `.env.example` bez zmian. Nie wykonano commitu, pusha ani wdrozenia. Checklist PR: DB/env nie dotyczy; przygotowanie wydania opisano; brak migracji i zmiany migration gate; frontend nie wymaga wydania. Standardowy release verify pozostaje po stronie przyszlego wdrozenia.
## 2026-11-04 - lokalne migracje do testu poprawki AI

- Cel potwierdzony na zywo: development, 127.0.0.1/envi_16_06, MariaDB 10.6.27, serwer LAPTOP-EPM3PSG5. Zakres SQL z osobnej kopii 41fe843, bez lokalnych migracji PS-MC z glownego checkoutu.
- Wykonano 15 zweryfikowanych brakow: contracts/013; letters/005; projects/001; sbAccess/001,003,004,005,006,007; signing/001..005; staff/002. Kontrola po kazdej migracji: obecne tabele, kolumny, nazwane indeksy i ograniczenia. Koncowy odczyt information_schema: 128 tabel. Wszystkie 15 wpisow rejestru ma zgodne sumy SQL.
- Blad Projects.FundingAgreementNumber usuniety: dodano FundingAgreementNumber i Program (VARCHAR(50), NULL); zapytanie wybierajace wszystkie pola z komunikatu wykonano z LIMIT 0. Liczby wierszy Projects, Contracts, Letters, Offers, StaffMembers i LetterEvents przed/po identyczne. SbAccess pozostaje pusty; migracja 002 nadajaca dostepy konkretnym osobom pominieta.
- Rejestr historyczny NIE jest zakwalifikowany globalnie: 24 zgodne wpisy (15 nowych i 9 zastanych), 67 niezarejestrowanych historycznych plikow i jedna zastana rozbieznosc checksum src/invoices/migrations/011_create_invoice_series_requests.sql. Bez automatycznego baseline, nadpisania checksum ani wykonania danych historycznych. Globalny migrate:verify nie ma statusu PASS. Nie jest to dowod testu UI/AI ani dostepu do platnego modelu.
- Dwie proby zatrzymaly sie przed pierwsza migracja na odczycie rejestru (blad mysql2 execute bez parametrow); uzyto zwyklego SELECT w tymczasowym pomocniku, bez modyfikacji runnera ani zaleznosci. Kolejny przebieg wszystkich 15 migracji zakonczony powodzeniem.
- Rollback: zachowac nowe tabele i kolumny, w razie potrzeby wylaczyc korzystajace z nich funkcje; bez DROP, usuwania danych i migracji down. MariaDB DDL zatwierdza sie niejawnie. Produkcja/Google/push/deploy/env/frontend bez zmian. `.env.example` bez zmian.
- Dowody lokalne obok worktree: db-preflight.json, db-execution-plan.json, db-applied.json, db-after.json; stan lokalny: tmp/db-migration-state/local-development.json. Opis dotyczy wspoldzielonej lokalnej bazy, nie produkcji.

## 2026-11-08 - PE1b: niezależna flaga FIN i drugi odbiorca kont

- Migracja addytywna: `src/persons/migrations/011_add_person_accounts_fin_enabled.sql` dodaje `PersonAccounts.FinEnabled TINYINT(1) NOT NULL DEFAULT 0` z komentarzem i `IF NOT EXISTS`. Bez UPDATE/DELETE, zmian dotychczasowych wartości i zmian ENUM `FidmanSyncOutbox.Kind`. Migracji ani poleceń łączących się z rzeczywistą bazą nie uruchamiano.
- Kolejność wdrożenia: po osobnej zgodzie i próbie na odizolowanej kopii wykonać migrację 011 PRZED wdrożeniem kodu odczytującego nową kolumnę; następnie ustawić `FIN_SYNC_BASE_URL` (baza URL bez `/api/ps-sync`) i tajny `FIN_SYNC_TOKEN` w konfiguracji środowiska/Heroku. Nazwy bez wartości dodano w `.env.example`; istniejąca konfiguracja FIDmana pozostaje niezależna. Nie wykonywano wdrożenia ani zmian config vars.
- Flaga FIN jest jawnym wyborem w PS: zapis konta kolejkuje osobny `user.upsert`, nawet bez konfiguracji FIN. Błąd `[FIN] ...` zapisuje FAILED i zwiększa Attempts; wspólny drainer ponawia do dotychczasowego limitu prób. FIN korzysta z istniejącego interwału `FIDMAN_SYNC_DRAIN_INTERVAL_MS`; po wyczerpaniu prób samo ustawienie env nie wznowi wpisów, należy ponownie zapisać konto, aby utworzyć świeży wpis.
- Backfill kont: `yarn ts-node src/scripts/fidmanUserBackfill.ts --dry-run --recipient=fin` lub `--recipient=all`; dopiero po sprawdzeniu celu i zgodzie użyć `--apply`. Domyślnie odbiorca `fidman`; każdy zbiór wybierany własną flagą. `fin/all` wymaga obu zmiennych FIN przed dostępem do bazy. Skrypt tylko kolejkuje, dostarcza drainer.
- Dowód migracji na lokalnej kopii (do wykonania osobno): utrwalić uporządkowany odczyt WSZYSTKICH dotychczasowych kolumn `PersonAccounts` i definicję ENUM outboxu; wykonać wyłącznie SQL 011 dwukrotnie na tej kopii; sprawdzić typ/null/default/komentarz nowej kolumny i `COUNT(*) WHERE FinEnabled <> 0 = 0`; porównać ponownie te same dotychczasowe kolumny i ENUM. Oczekiwane: identyczne dane i ENUM, brak błędu przy powtórzeniu. Nie używać konfiguracji realnej bazy ani domyślnego celu produkcyjnego.
- Frontend pozostaje poza zakresem: API przyjmuje `finEnabled` trasą konta v2 i zwraca `_finEnabled` na liście uprawnień. Plakietka FIDmana wyklucza FIN przed wyborem MAX(Id). Osobny model/plakietka statusu FIN pozostawiony do zadania UI; stan dostaw FIN jest w outboxie. Bez zmian w ENVI.ProjectSite i GitHub Pages.
- PR checklist przejrzany: DB/env/migracja i wymagane akcje opisane powyżej; Heroku wymaga jedynie przyszłego ustawienia env i wdrożenia; migration gate bez zmiany (nie uruchamiano `migrate:verify`, bo łączy się z bazą). Wpływ na klienta opisany powyżej, bez frontend pointera w tym zadaniu. PR/commit/push nie wykonywano, szablon PR pozostaje szablonem.
- Weryfikacja PE1b: `yarn --no-default-rc --ignore-engines tsc --noEmit -p tsconfig.json` PASS; `yarn --no-default-rc --ignore-engines jest src/contracts src/persons src/Admin src/scripts/__tests__/fidmanUserBackfill.test.ts --silent` PASS (87 zestawów, 996 testów), w tym prawdziwy fetch do `http.createServer` na porcie 0. DB/fetch mockowane poza lokalną atrapą HTTP, `loadEnv` w testach backfillu mockowane. `git diff --check` PASS. Node 24.19.0 poza engines; bez zmian package.json/yarn.lock, bez `.env`, realnej DB i realnych odbiorców. Przegląd diffu: poprawność, kontrakt i prostota; bez blokujących ustaleń.

## 2026-11-11 — Pomoc ENVI w PS

- Dodano tabelę licznika `PomocApiUsage`: `src/pomoc/migrations/001_create_pomoc_api_usage.sql` i jawny plik `_down.sql`. Migracja addytywna, bez zmian istniejących danych. Nie wykonywano SQL ani połączeń do rzeczywistej bazy; kontrola migracji i jej wpisu w rejestrze jest krokiem operatora przed release. `migrate:apply` obejmuje całą listę oczekujących migracji — najpierw przegląd celu i listy. Istniejący release gate `migrate:verify` pozostaje bez zmian i nie został uruchomiony.
- `.env.example`: puste `POMOC_ANTHROPIC_API_KEY`, `POMOC_CANON_TOKEN`, `POMOC_USERS` i opcjonalny `POMOC_SITE_DIR`. Brak klucza/listy wyłącza moduł. Nie zmieniono plików `.env*` poza przykładem ani config vars Heroku.
- `yarn build` tworzy filtrowaną kopię kodu serwera i ekranu, następnie kompiluje TS. Lokalny ekran: `../pomoc-site` lub argument/zmienna katalogu; Heroku: publiczne archiwum master, a przy błędzie ostrzeżenie i sam serwer. Etykieta z istniejącego SHA Heroku/git. Ponowny deploy samego ekranu nie odświeża kopii.
- Płatne pytania wymagają osobistej sesji i e-maila z listy; maszyny/klucze agentów odrzucone. Role zakresowe mają tylko własne przypisania projektów przy odczycie kontraktu. Limit JSON 256 kB przed ogólnym parserem 10 MB. Wynik w istniejącym `TaskStore` (HTTP 202 i polling); rozmowa w pamięci ekranu, koszt w DB. Obecny wzorzec wymaga pojedynczego procesu web/dyno — wspólne blokady i magazyn zadań potrzebne przy skalowaniu.
- Frontend: oddzielne repo `pomoc-site`, przycisk w głównym pasku, panel ENVI Agenta, F1 bez kolizji z istniejącym skrótem, trzy znaczniki przycisków. `bugEvents` obsługuje awarie, nie formularz użytkownika; szkic zgłoszenia kopiowany do schowka. Brak dotychczasowej pozycji „Pomoc” w głównym menu; istniejące etykiety pozostają.
- Instrukcja, rollback i wypełniona lista PR: [Pomoc ENVI — wdrożenie](../runbooks/pomoc-envi.md). Nie oznaczamy przyszłych PR jako już zweryfikowanych w ogólnym szablonie. Brak commit/push/deploy.

- Weryfikacja końcowa: `tsc` przed/po 0/0 błędów w obu repo; Jest serwera 2976 zal./1 błąd/5 pom. → 3000 zal./0 błędów/5 pom.; Vitest ekranu 918 → 926 zal., bez błędów. Webpack PASS do katalogu tymczasowego. 23 nowe testy serwera i 8 ekranu, wyłącznie atrapy modelu/bazy. Szczegóły przejściowych timeoutów, przeglądu i pełna lista plików w podlinkowanej instrukcji.

### 2026-11-11 — poprawki Pomocy po etapie A

- Kolejność wydania: najpierw scalić ekran do `master` i opublikować Pages, następnie wykonać migrację produkcyjną, potem wdrożyć serwer. Przed wpisaniem kogokolwiek do `POMOC_USERS` potwierdzić dokładnie jeden proces web na Heroku (jedno dyno i jeden proces aplikacji). Procedura i wypełniona lista PR: [runbook Pomocy](../runbooks/pomoc-envi.md).
- Kopia kodu zapisuje pełne SHA obu repozytoriów; ekran z Heroku identyfikowany przez PAX publicznego tarballa `master`, bez gita/tokena. Przy braku SHA etykieta zachowuje datę budowy. Zmiana samego ekranu wymaga ponownej budowy serwera, aby odświeżyć kopię. Po wydaniu sprawdzić co najmniej dwa kolejne pytania i osobne wpisy kosztu.
- Bez nowych migracji, kluczy env, zmian `.env.example`, sekretów lub konfiguracji Heroku. Istniejąca bramka `migrate:verify` bez zmian; nie łączono się z rzeczywistą DB. Lista PR przejrzana i wypełniona w runbooku, szablon PR pozostaje ogólny. Bez commitu, pusha i wdrożenia.
- Weryfikacja poprawek: Pomoc serwera 23 → 26 testów (wewnętrzny zestaw snapshotu 1 → 3), Pomoc ekranu 8 → 10; pełny Jest 3000 → 3003 zaliczonych, 5 pominiętych bez zmian; pełny Vitest 926 → 928 zaliczonych. `tsc --noEmit` przed/po: zero błędów w obu repo. Test czasu odtworzył komunikat rzeczywistego `decideStart` przed poprawką; test trasy wykrył chwilowe usunięcie kontroli autora. Publiczny tarball pobrany i SHA PAX odczytane; lokalny manifest zawiera SHA obu repo. Przegląd końcowego diffu bez ustaleń blokujących, `git diff --check` PASS w obu repo. Bez próby prawdziwego modelu, rzeczywistej DB, przeglądarki i Heroku.

### 2026-11-11 — Pomoc dla pracowników ENVI

- Konfiguracja po wdrożeniu serwera: ustawić `POMOC_ROLES=ENVI_MANAGER,ENVI_EMPLOYEE` (CSV dokładnych nazw ról); przykład dodano do `.env.example`, zasady i wycofanie opisano w [runbooku Pomocy](../runbooks/pomoc-envi.md). Brak zmiennej zachowuje dostęp tylko przez `POMOC_USERS`; e-mail z tej listy nadal jest niezależną podstawą dostępu. Wykluczenia agentów i wymóg poprawnego `enviId` pozostają przed obiema listami, a polityka i koszt nadal dotyczą zalogowanej osoby.
- Globalne `busy` bez zmian: drugi użytkownik dostaje odmowę podczas obsługi pierwszego. Najmniejszy kolejny krok to ograniczona kolejka FIFO w jednym procesie zamiast odmowy, z zachowaniem szeregowej kontroli budżetu, przebiegu i zapisu kosztu.
- Checklist PR przejrzany i wypełniony dla tej zmiany: [x] dokumentacja env i `.env.example`; [x] przyszła konfiguracja Heroku wskazana powyżej, nadal jeden proces web; [x] działania lokalne ograniczone do testów, bez instalacji; [x] SQL/migracje/migration gate bez zmian, `migrate:verify` nie dotyczy; [x] frontend i GitHub Pages bez zmian, bez osobnego wydania klienta. Ogólny szablon PR pozostaje szablonem. Bez commitu, sieci, rzeczywistej DB, modelu i zmian produkcyjnej konfiguracji.
- Weryfikacja offline (`YARN_IGNORE_ENGINES=true`): `yarn --no-default-rc jest src/pomoc --runInBand` — 40/40 testów, 2 zestawy (14 nowych przypadków); `yarn --no-default-rc tsc --noEmit` — 0 błędów; `yarn --no-default-rc jest --silent` — 3017 zaliczonych, 5 pominiętych, 216 zestawów zaliczonych i 2 pominięte. Ręczny przegląd końcowego diffu bez ustaleń blokujących; `git diff --check` PASS.

- 2026-12-18, produkcja envi-konsulting.kylos.pl/envikons_myEnvi. Zastosowano wyłącznie src/sbAccess/migrations/008_sb_conflicts.sql. Odczyt po migracji potwierdził 9 kolumn, klucz główny i 2 klucze obce. 116 migracji, 0 oczekujących, 0 rozbieżności. Kopia definicji tabel i rejestru migracji w C:/systems-dev/ps-envi/backups/pre-sb008-20261218-2156-schema.json. Bez eksportu danych osób. Przy wycofaniu przywrócić kod PS, pozostawić tabelę i zgłoszenia. Bez nowych zmiennych środowiska.

### KORESPONDENCJA-4 / 011 po 010

- [ ] Zabezpiecz IncomingMails i MailboxMessages, zatrzymaj synchronizację. Porównaj wynik przed i po 011_mail_decisions.sql.
  `SELECT SyncStatus, COUNT(*) FROM IncomingMails WHERE OriginalMessageId IS NULL AND MessageId LIKE '%@ps.collision>' GROUP BY SyncStatus`
- [ ] Sprawdź liczbę wiadomości i położeń. Pozostałe kolizje są chronione, aktywne UID wracają w ograniczonej kolejce ponowień. Brak położenia wymaga weryfikacji źródła. Nie odtwarzaj historycznych decyzji o odpięciu z samego NULL.
- [ ] Na klonie sprawdź ręczne B → brak i spóźnioną kopię A. Przed 011_down zabezpiecz CaseManuallySet, wycofaj kod zależny od kolumny. Oryginały pozostają w kolumnie 010.

## 2026-12-23 — SPRAWY_PS-1: serwer ekranu „Sprawy projektów” (tylko lokalnie)

- Migracja `src/topics/migrations/001_topics.sql` (+ `_down.sql`): nowe tabele `Topics`, `Topics_Cases`, `Topics_Letters`, `TopicRelations`, `TopicSteps`, `TopicEvents`; istniejące tabele bez zmian. Sprawdzona up/down/up na `localhost/envikons_local`, bez wpisu w `SchemaMigrations`. Produkcji nie ruszano.
- Wpływ kluczy obcych: usunięcie umowy kasuje jej sprawy, kroki i historię; osoby lub podmiotu użytego w kroku albo historii nie da się usunąć.
- [ ] Przed wydaniem serwera wykonać migrację na produkcji (za zgodą właściciela). Bez nowych zmiennych środowiska.
- Trasy `/v2/topics*` i `/v2/topic-steps*`: role zakresowe 403, wpisy w `agentRouteTable.ts`. Front jeszcze ich nie używa.

## 2026-12-23 — SPRAWY_PS-3: tryb planowania (tylko lokalnie)

- Migracja `src/scrumboard/migrations/006_planning_reviews.sql` (+ `_down.sql`): nowa tabela `PlanningReviews`. Zastępuje `ScrumboardContractStatuses` (stara zostaje nieużywana, do osobnego usunięcia). Sprawdzona up/down/up na `localhost/envikons_local`.
- [ ] Na produkcji migracja przed wydaniem serwera (za zgodą właściciela): bez tabeli nie działa też znacznik „Omówiony na planowaniu” w Scrumboardzie i raport godzin.
- Znacznik w Scrumboardzie dotyczy odtąd bieżącego tygodnia i w poniedziałek zaczyna się od zera. Bez nowych zmiennych środowiska.

## 2026-12-30 — poufne rozmowy

- Lokalnie zastosowano letters/015_mail_privacy. Zweryfikowano rejestr migracji, klucz główny MailThreadPrivacy, pola decyzji szkicu, indeks wątku prób i uzupełnienie identyfikatorów wcześniejszych prób.
- Przed udostępnieniem zastosować migrację przed serwerem, uaktualnić wszystkie procesy synchronizacji, wycofać stare hasła IMAP i bazy oraz kopie osób bez uprawnień. Sprawdzić dostęp do plików poza PS.
- Cofanie po wyłączeniu dostępu osób spoza ENVI i zabezpieczeniu decyzji. Plik 015_mail_privacy_down.sql usuwa oznaczenia.

- [ ] Po wydaniu serwera i zatrzymaniu wszystkich starych procesów ponownie wykonać sam końcowy `UPDATE` z `src/letters/migrations/015_mail_privacy.sql`. Uzupełnia wyłącznie puste klucze prób z okna wydania. Serwer naprawia je też przy pierwszym dopasowaniu wiadomości lub ponowieniu. Sprawdzić, czy `SELECT COUNT(*) FROM MailDispatchAttempts WHERE MessageId IS NOT NULL AND ThreadKey IS NULL` zwraca zero.
