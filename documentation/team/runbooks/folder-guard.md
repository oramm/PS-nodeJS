# Strażnik folderów PS — pomiar i włączenie

Przed pierwszym włączeniem dyspozytor mierzy zaległości. Odczyt produkcyjnej bazy i prawdziwego Dysku:

```powershell
yarn cross-env NODE_ENV=production TS_NODE_FILES=true ts-node src/scripts/folder-guard.ts --dry-run
```

Wymagane: konfiguracja bazy PS oraz OAuth Google (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `REFRESH_TOKEN`) konta systemowego. Sprawdzić wypisywany przez `loadEnv` cel bazy. Komenda wypisuje JSON z licznikami i pełnymi listami; nie przywraca folderów, nie zapisuje stanu deduplikacji i nie wysyła zgłoszeń. Bez argumentów skrypt także działa na sucho. Jawne `--apply` wykonuje przywrócenia i zgłoszenia — wymaga odrębnego GO na rzeczywistych danych.

Do próby na dysku testowym z lokalną kopią bazy dodaj `--drive-id=<id dysku współdzielonego>` do `--dry-run` lub `--apply`: kontrola i przywracanie obejmą tylko foldery tego dysku, bez GET dla ID spoza spisu i z osobnym stanem deduplikacji.

Po ocenie wyniku właściciel osobno decyduje o `FOLDER_GUARD_CRON_ENABLED=true` na produkcji. Domyślny harmonogram `FOLDER_GUARD_CRON_EXPRESSION=15 * * * *` oznacza raz na godzinę, o 15. minucie, według czasu serwera. Cron powinien wyzwalać jeden proces; blokada lokalna nie synchronizuje kilku dyno. Uśpienie/restart dyno może ominąć godzinę kontroli.

Raport to jeden zbiorczy wpis `BugEvents` i jeden mail według wzorca raportów serwera. Stan pod odciskiem strażnika jest wspólny dla przebiegów tego środowiska; pozostawić rekord aktywny, aby retencja zamkniętych zgłoszeń go nie usunęła. Nowe ustalenia otwierają zamknięty wpis ponownie. Po odzyskaniu dostępu lub poprawieniu położenia folderu późniejszy nawrót problemu zostanie zgłoszony ponownie. Przy awarii poczty raport pozostaje w bazie; automatycznej ponownej wysyłki maila nie ma.

Spis jest stronicowany po wszystkich dostępnych dyskach współdzielonych oraz własnych folderach konta. Tylko brakujące ID i brakujący przodkowie wymagają osobnego odczytu. Historyczne 404 są ponownie sprawdzane (może wrócić dostęp), lecz nie wracają w kolejnych zgłoszeniach. Duża liczba takich braków zwiększy koszt odczytu — zmierzyć go przed włączeniem.

Wyłączenie: `FOLDER_GUARD_CRON_ENABLED=false` i restart. Foldery już przywrócone pozostają przywrócone. Foldery specjalne nie są samodzielnie pilnowane. Foldery projektów, ofert i zapisane w `CaseTypeFolders` służą tylko jako znani przodkowie; etapy i sprawy ofertowe są kontrolowane tak samo jak kontraktowe. Dla historycznych spraw bez `CaseTypeFolders` rodzic jest rozpoznawany po jednoznacznej nazwie folderu typu pod etapem; brak lub niejednoznaczność powoduje zgłoszenie bez zmiany położenia.
