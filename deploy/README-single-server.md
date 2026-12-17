# AgentDeck Relay на сервере с занятыми 80/443 (nginx + systemd)

Этот вариант подходит для VPS, на котором уже работают другие сервисы (например, nginx на `:80` и другие прокси/сайты на `:443`): Relay слушает локально `127.0.0.1:8787`, а nginx публикует его на отдельном HTTPS-порту (например, **:8444**) с сертификатом Let's Encrypt. Существующие сайты не затрагиваются.

В примерах ниже замените `relay.example.com`, `SERVER_IP` и `admin@example.com` на ваши реальные значения.

## 1. Relay (systemd)

Соберите бандл на своей машине:

```bash
npm run build -w @agentdeck/relay
```

Скопируйте на сервер `packages/relay/dist/relay.mjs`, каталог `node_modules/ws`, unit из `deploy/relay.service` и создайте `/etc/agentdeck/relay.env`:

```bash
scp packages/relay/dist/relay.mjs root@SERVER_IP:/opt/agentdeck/relay.mjs
scp -r node_modules/ws root@SERVER_IP:/opt/agentdeck/node_modules/
scp deploy/relay.service root@SERVER_IP:/etc/systemd/system/agentdeck-relay.service
ssh root@SERVER_IP 'install -d -m 0750 /etc/agentdeck; cat > /etc/agentdeck/relay.env <<EOF
PUBLIC_URL=https://relay.example.com:8444
RELAY_SECRET=$(openssl rand -hex 32)
ALLOW_REGISTRATION=first-user
TRUST_PROXY=true
TRUSTED_PROXIES=127.0.0.1,::1
EOF
chmod 600 /etc/agentdeck/relay.env
systemctl daemon-reload && systemctl enable --now agentdeck-relay
curl -fsS http://127.0.0.1:8787/v1/healthz'
```

Для первичной установки используйте `ALLOW_REGISTRATION=first-user`: первый зарегистрированный аккаунт станет администратором, а последующие самрегистрации будут отклонены. После создания владельца выставьте `ALLOW_REGISTRATION=false` и перезапустите `agentdeck-relay`. Остальных пользователей администратор может добавлять прямо из приложения (*Настройки → Пользователи сервера*).

## 2. nginx и TLS

Скопируйте шаблоны и подставьте свой домен вместо `relay.example.com`:

```bash
install -m 0644 deploy/nginx/agentdeck-map.conf /etc/nginx/conf.d/agentdeck-map.conf
install -m 0644 deploy/nginx/relay-80.conf.example /etc/nginx/sites-available/agentdeck-relay-80
install -m 0644 deploy/nginx/relay-8444.conf.example /etc/nginx/sites-available/agentdeck-relay-8444
# Отредактируйте server_name и пути к сертификатам в обоих файлах
ln -sf /etc/nginx/sites-available/agentdeck-relay-80 /etc/nginx/sites-enabled/
ln -sf /etc/nginx/sites-available/agentdeck-relay-8444 /etc/nginx/sites-enabled/
nginx -t
```

Выпуск сертификата (до включения 8444-конфига достаточно 80-конфига):

```bash
certbot certonly --webroot -w /var/www/letsencrypt \
  -d relay.example.com \
  --non-interactive --agree-tos -m admin@example.com \
  --deploy-hook 'systemctl reload nginx'
systemctl reload nginx
curl -fsS https://relay.example.com:8444/v1/healthz
```

Проверить автопродление: `systemctl list-timers | grep certbot` (или `certbot renew --dry-run`).

## 3. Привязка компьютера

После создания аккаунта в приложении:

```bash
npm exec agentdeck-host -- pair <КОД> --relay https://relay.example.com:8444
npm exec agentdeck-host -- install-service --start   # macOS launchd / Linux systemd / Windows Task Scheduler
```

Проверка без телефона:

```bash
RELAY_URL=https://relay.example.com:8444 EMAIL=admin@example.com PASSWORD=... AGENT=dsh REAL_PROMPT=1 \
  npx tsx scripts/verify-production.ts
```

## 4. Публичные скачивания

Relay отдаёт публично (без авторизации): `install-windows.ps1`, `agentdeck-host-windows.zip`, `install-linux.sh`, `agentdeck-host-linux.tar.gz` и `version.json`. APK `/download/agentdeck.apk` по умолчанию требует авторизацию (`ALLOW_PUBLIC_APK=false`). Скопируйте артефакты из `dist/` в `/opt/agentdeck/dist/` и укажите `APK_PATH=/opt/agentdeck/dist/agentdeck-debug.apk`, чтобы обновления работали через ваш сервер.

## 5. Эксплуатация

- Логи relay: `journalctl -u agentdeck-relay -f`
- Данные: `/var/lib/agentdeck-relay` (`DynamicUser=yes`, `0700`)
- nginx: `/var/log/nginx/{access,error}.log`
- Обновление relay: заменить `/opt/agentdeck/relay.mjs` и выполнить `systemctl restart agentdeck-relay`
- Порт `8444` (или выбранный вами порт) должен быть открыт во внешнем firewall.
