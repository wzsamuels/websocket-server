server {
    if ($host = websocket.zach-samuels.com) {
        return 301 https://$host$request_uri;
    } # managed by Certbot

    listen 80;
    server_name websocket.zach-samuels.com;
    # (The old location / block here never ran: the redirect above always matches.)
}

server {
    listen 443 ssl;
    server_name websocket.zach-samuels.com;
    ssl_certificate /etc/letsencrypt/live/websocket.zach-samuels.com/fullchain.pem; # managed by Certbot
    ssl_certificate_key /etc/letsencrypt/live/websocket.zach-samuels.com/privkey.pem; # managed by Certbot
    # Required behind Cloudflare: without these TLS settings its handshake with
    # this site fails (error 525), even though direct connections work.
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    location / {
        # Keep "localhost": server.js listens on 'localhost', which Node may
        # bind to ::1 rather than 127.0.0.1. Nginx tries both addresses.
        proxy_pass http://localhost:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Nginx closes a websocket after 60s with no message from the app
        # (proxy_read_timeout default). Cloudflare's idle limit (~100s) is
        # looser, so whatever keeps connections alive today keeps working.
    }
}
