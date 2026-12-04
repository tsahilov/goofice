# covtorking.ru

Подготовленные маршруты:
- `/` — сообщество;
- `/otmechalka/` — отмечалка;
- `/community/` — перенаправление на главную с сохранением query/hash в браузере.

## Состояние подготовки, 4 декабря 2026

Домен covtorking.ru привязан к GitHub Pages репозитория tsahilov/goofice.
Маршруты и workflow отправлены в main, публикация коммита 6821ef9 завершилась успешно.
На момент переключения публичный DNS ещё возвращал NXDOMAIN для covtorking.ru.
Сертификат HTTPS ещё не выпущен; Enforce HTTPS пока выключен.
Записи REG.RU добавлены владельцем, нужно дождаться их появления в публичном DNS.

## REG.RU

В карточке домена проверьте завершение регистрации и делегирование.
Если используется бесплатный DNS REG.RU, серверы: `ns1.reg.ru`, `ns2.reg.ru`.
Для делегированного домена ресурсные записи можно подготовить в панели REG.RU:

| Тип | Имя | Значение |
| --- | --- | --- |
| A | @ | 185.199.108.153 |
| A | @ | 185.199.109.153 |
| A | @ | 185.199.110.153 |
| A | @ | 185.199.111.153 |
| CNAME | www | tsahilov.github.io |

TTL — по умолчанию. Записи A/AAAA парковки для @ и конфликтующие записи www
заменяются; MX и TXT, если есть, сохраняются. Новые AAAA не обязательны.
Фактическое переключение нужно согласовать с привязкой домена в GitHub Pages:
GitHub рекомендует сначала закрепить Custom domain, затем направлять DNS на Pages.

## Переключение GitHub Pages

1. В `tsahilov/goofice` → Settings → Pages задать Custom domain: `covtorking.ru`.
   Настройки личного сайта `tsahilov.github.io` с доменом alantsahilov.ru не менять.
2. Отправить подготовленные маршруты и workflow в main и запустить pages.yml.
   Workflow получает base_path из actions/configure-pages: с собственным доменом
   ресурсные пути будут от `/`, без домена сохраняется `/goofice/`.
   Отдельный CNAME-файл для этого workflow не нужен.
3. Применить A/CNAME в REG.RU и дождаться, пока GitHub подтвердит DNS.
4. Дождаться выпуска сертификата и включить Enforce HTTPS.
   При отсутствии подходящего сертификата эта опция временно недоступна.
5. Проверить главную, отмечалку, ресурсы и переключение страниц.

Прежние ссылки на /community/ обработает перенаправление.
Старый корень /goofice/ после смены главной будет вести в сообщество.
Firestore остаётся прежним: участники и отметки не переносятся и не удаляются.
Выбранное имя хранится браузером отдельно для каждого домена — его нужно выбрать заново.

## Telegram-бот

В `bot/worker.mjs` подготовлено SITE = https://covtorking.ru/otmechalka/.
После запуска домена нужно загрузить этот файл в существующий Cloudflare Worker
gooffice-bot и нажать Deploy. Секреты, KV, подписки и расписание остаются прежними.
Пуш в GitHub сам по себе работающий Worker не обновляет.

## Источники

- https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site
- https://github.com/actions/configure-pages/blob/v5/action.yml
- https://help.reg.ru/support/dns-servery-i-nastroyka-zony/nastroyka-resursnykh-zapisey-dns/nastroyka-resursnykh-zapisey-v-lichnom-kabinete
