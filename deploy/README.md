# Развёртывание AgentDeck Relay

## VPS с HTTPS

1. Создайте DNS-запись `A` для `relay.example.com` с публичным IPv4 VPS. Добавляйте `AAAA` только если VPS доступен по IPv6.
2. Откройте входящие TCP-порты 80 и 443 в firewall VPS и в панели провайдера. Сохраните доступ к SSH. Порт 8787 остаётся во внутренней сети Docker. На компьютере с агентами входящие порты не нужны.
3. Установите Docker Engine с плагином Compose. В корне репозитория подготовьте настройки и укажите свои домен и email.

   ```bash
   cp deploy/.env.example deploy/.env
   chmod 600 deploy/.env
   nano deploy/.env
   docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
   curl -fsS https://relay.example.com/v1/healthz
   ```

   Caddy получит сертификат, перенаправит HTTP на HTTPS и передаст WebSocket-подключения relay. Если `RELAY_SECRET` пуст, relay создаст постоянный ключ в томе данных. Для диагностики используйте `docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs --tail=100`.

4. В приложении введите `https://relay.example.com` и зарегистрируйте аккаунт. После регистрации нужных аккаунтов установите `ALLOW_REGISTRATION=false` в `deploy/.env` и примените настройки.

   ```bash
   docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d relay
   ```

5. В приложении добавьте хост и скопируйте одноразовый код. На компьютере с агентами выполните команды ниже, подставив свой код и домен. Через несколько секунд проверьте статус хоста в приложении.

   ```bash
   agentdeck-host pair 7K4M-9Q2P --relay https://relay.example.com
   agentdeck-host run
   ```

## Резервная копия

В томе `relay_data` хранятся аккаунты, сессии, пары, история задач и автоматически сгенерированный ключ. Сохраните также `deploy/.env`, особенно если задали `RELAY_SECRET` вручную. Создайте архив из корня репозитория. Relay остановится на время копирования.

```bash
umask 077
docker compose --env-file deploy/.env -f deploy/docker-compose.yml stop relay
docker compose --env-file deploy/.env -f deploy/docker-compose.yml run --rm --no-deps -T --entrypoint tar relay -czf - -C /data . > relay-backup.tar.gz
docker compose --env-file deploy/.env -f deploy/docker-compose.yml start relay
tar -tzf relay-backup.tar.gz
```

Храните архив и настройки в закрытом хранилище. Для восстановления остановите relay и распакуйте архив в пустой том `relay_data` от имени пользователя контейнера. Используйте тот же `RELAY_SECRET`, если он был задан. Затем запустите relay, проверьте `/v1/healthz` и убедитесь, что хосты снова подключились.

## Запуск через systemd

Соберите bundle командой `npm run build -w @agentdeck/relay`. Скопируйте `packages/relay/dist/relay.mjs` в `/opt/agentdeck/relay.mjs`, а `node_modules/ws` в `/opt/agentdeck/node_modules/ws`. Установите Node 24 в `/usr/bin/node` или укажите его фактический путь в `ExecStart`.

Создайте `/etc/agentdeck/relay.env` с правами `0600`. Укажите `PUBLIC_URL=https://relay.example.com` и нужное значение `ALLOW_REGISTRATION`. При использовании отдельного Caddy направьте `reverse_proxy` на `127.0.0.1:8787`, а для передачи IP клиента из приведённого Caddyfile установите `TRUST_PROXY=true`. Systemd создаст каталог данных `/var/lib/agentdeck-relay`.

```bash
sudo install -m 0644 deploy/relay.service /etc/systemd/system/agentdeck-relay.service
sudo systemctl daemon-reload
sudo systemctl enable --now agentdeck-relay
sudo journalctl -u agentdeck-relay -n 100
```

## Резервный режим в локальной сети

Подставьте LAN-адрес компьютера с relay вместо `192.168.1.50`. Разрешите TCP 8787 только в своей подсети. Используйте тот же адрес в приложении и при привязке хоста. Этот режим передаёт учётные данные по HTTP и подходит только для доверенной сети.

```bash
HOST=192.168.1.50 PORT=8787 PUBLIC_URL=http://192.168.1.50:8787 DATA_DIR=./data npm run start -w @agentdeck/relay
```
