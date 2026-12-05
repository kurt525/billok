#!/usr/bin/env python3
"""Issue #1 8.10: safe Nginx/HTTPS release staging without deploying anything.

The tests never bind or publish a network port and do not request certificates.
"""
from pathlib import Path
import json
import re
import runpy
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
NGINX = ROOT / "ops/billok/nginx"
COMPOSE = ROOT / "docker/docker-compose.yml"


class BillokHttpsProxyTests(unittest.TestCase):
    def test_upstream_docker_port_can_only_bind_ipv4_loopback(self):
        cfg = json.loads(subprocess.run(
            ["docker", "compose", "-f", str(COMPOSE), "config", "--format", "json"],
            check=True, capture_output=True, text=True, timeout=15,
        ).stdout)
        app = cfg["services"]["billok"]
        ports = app.get("ports")
        self.assertEqual(len(ports), 1)
        self.assertEqual(ports[0]["host_ip"], "127.0.0.1")
        self.assertEqual(str(ports[0]["published"]), "3000")
        self.assertEqual(int(ports[0]["target"]), 3000)
        self.assertNotIn("network_mode", app)
        self.assertNotIn("privileged", app)

    def test_acme_stage_has_only_http_challenge_without_app_proxy(self):
        conf = (NGINX / "billok-acme.conf").read_text(encoding="utf-8")
        self.assertIn("listen 89.169.2.31:80;", conf)
        self.assertIn("server_name billok.ru;", conf)
        self.assertIn("location ^~ /.well-known/acme-challenge/", conf)
        self.assertIn("root /var/www/billok-acme;", conf)
        self.assertIn("try_files $uri =404;", conf)
        self.assertIn("return 404;", conf)
        for forbidden in ("proxy_pass", "ssl_certificate", "listen 89.169.2.31:443"):
            self.assertNotIn(forbidden, conf)

    def test_https_stage_has_own_domain_cert_and_modern_tls(self):
        conf = (NGINX / "billok-https.conf").read_text(encoding="utf-8")
        self.assertIn("listen 89.169.2.31:80;", conf)
        self.assertIn("listen 89.169.2.31:443 ssl;", conf)
        self.assertEqual(conf.count("server_name billok.ru;"), 2)
        self.assertIn("ssl_certificate /etc/letsencrypt/live/billok.ru/fullchain.pem;", conf)
        self.assertIn("ssl_certificate_key /etc/letsencrypt/live/billok.ru/privkey.pem;", conf)
        self.assertIn("ssl_protocols TLSv1.2 TLSv1.3;", conf)
        self.assertIn('Strict-Transport-Security "max-age=31536000"', conf)
        self.assertIn('add_header X-Content-Type-Options nosniff always;', conf)
        self.assertIn("return 308 https://billok.ru$request_uri;", conf)

    def test_proxy_is_loopback_only_and_untrusted_forwarded_headers_not_passed(self):
        conf = (NGINX / "billok-https.conf").read_text(encoding="utf-8")
        self.assertEqual(conf.count("proxy_pass http://127.0.0.1:3000;"), 1)
        self.assertNotIn("proxy_pass http://0.0.0.0", conf)
        self.assertNotIn("$proxy_add_x_forwarded_for", conf)
        self.assertIn("proxy_set_header X-Forwarded-For $remote_addr;", conf)
        self.assertIn("proxy_set_header Host billok.ru;", conf)
        self.assertIn("proxy_set_header X-Forwarded-Proto https;", conf)
        self.assertIn("proxy_set_header X-Forwarded-Host billok.ru;", conf)
        self.assertIn("proxy_set_header X-Forwarded-Port 443;", conf)
        self.assertIn("proxy_set_header Upgrade $http_upgrade;", conf)
        self.assertIn("proxy_set_header Connection $billok_connection_upgrade;", conf)
        self.assertIn("proxy_buffering off;", conf)
        self.assertIn("proxy_read_timeout 3600s;", conf)

    def test_both_pilot_https_vhosts_drop_untrusted_proxy_identity(self):
        for name in ("billok-private.conf", "billok-https.conf"):
            with self.subTest(name=name):
                conf = (NGINX / name).read_text(encoding="utf-8")
                self.assertIn("set_real_ip_from unix:;", conf)
                self.assertIn("real_ip_recursive off;", conf)
                self.assertIn('proxy_set_header CF-Connecting-IP "";', conf)
                self.assertIn('proxy_set_header Forwarded "";', conf)
                self.assertIn("proxy_set_header X-Real-IP $remote_addr;", conf)
                self.assertIn("proxy_set_header X-Forwarded-For $remote_addr;", conf)
                self.assertIn("proxy_set_header Host billok.ru;", conf)
                self.assertIn("proxy_cache off;", conf)
                self.assertIn("proxy_hide_header X-Powered-By;", conf)
                self.assertIn("proxy_hide_header Referrer-Policy;", conf)
                self.assertIn("add_header Referrer-Policy no-referrer always;", conf)
                self.assertNotIn("$proxy_add_x_forwarded_for", conf)

    def test_pilot_logs_have_no_request_secrets_or_identity(self):
        common = (NGINX / "billok-pilot-common.conf").read_text(encoding="utf-8")
        log_format = common.split("log_format billok_pilot", 1)[1].split(";", 1)[0]
        self.assertEqual(set(re.findall(r"\$[a-z_0-9]+", log_format)),
                         {"$time_iso8601", "$status", "$request_time", "$body_bytes_sent"})
        for name in ("billok-acme.conf", "billok-private.conf", "billok-https.conf"):
            conf = (NGINX / name).read_text(encoding="utf-8")
            self.assertTrue(all(line.endswith(" billok_pilot;")
                                for line in conf.splitlines() if line.strip().startswith("access_log ")))
            self.assertEqual(conf.count("error_log /dev/null emerg;"), conf.count("server_name billok.ru;"))

    def test_private_and_public_templates_do_not_publish_internal_ports(self):
        private = (NGINX / "billok-private.conf").read_text(encoding="utf-8")
        public = (NGINX / "billok-https.conf").read_text(encoding="utf-8")
        self.assertIn("listen 10.77.77.1:443 ssl http2;", private)
        self.assertNotIn("89.169.2.31", private)
        self.assertNotIn("10.77.77.1", public)
        self.assertNotRegex(private + public, r"listen[^;]*:(3000|5432)\b")
        self.assertEqual((private + public).count("proxy_pass http://127.0.0.1:3000;"), 2)

    def test_certbot_hook_is_scoped_to_billok(self):
        hook = runpy.run_path(str(ROOT / "ops/billok/certbot-billok-deploy-hook.py"))
        self.assertFalse(hook["matches"]("/etc/letsencrypt/live/example.invalid", "example.invalid"))
        self.assertTrue(hook["matches"](hook["LINEAGE"], "billok.ru"))
        with self.assertRaises(RuntimeError):
            hook["matches"](hook["LINEAGE"], "billok.ru www.billok.ru")

    def test_certbot_hook_never_reloads_on_failed_preflight(self):
        hook = runpy.run_path(str(ROOT / "ops/billok/certbot-billok-deploy-hook.py"))
        g = hook["reload_nginx"].__globals__
        for mode, calls in (("ok", 2), ("pending", 0), ("nginx_fail", 1)):
            with self.subTest(mode=mode), \
                 patch.object(g["os"], "geteuid", return_value=0), \
                 patch.object(g["Path"], "lstat", return_value=SimpleNamespace(st_mode=0o40700, st_uid=0)), \
                 patch.object(g["os"], "open", return_value=42), \
                 patch.object(g["os"], "fstat", return_value=SimpleNamespace(st_mode=0o100600, st_uid=0)), \
                 patch.object(g["os"], "close") as close, \
                 patch.object(g["fcntl"], "flock"), \
                 patch.object(g["os"].path, "lexists", return_value=mode == "pending"), \
                 patch.object(g["subprocess"], "run", side_effect=(
                     subprocess.CalledProcessError(1, "nginx") if mode == "nginx_fail" else None
                 )) as run:
                if mode == "ok":
                    hook["reload_nginx"]()
                    self.assertEqual(run.call_args_list[0].args[0], ["/usr/sbin/nginx", "-t"])
                    self.assertEqual(run.call_args_list[1].args[0], ["/usr/bin/systemctl", "reload", "nginx"])
                else:
                    with self.assertRaises((RuntimeError, subprocess.CalledProcessError)):
                        hook["reload_nginx"]()
                self.assertEqual(run.call_count, calls)
                close.assert_called_once_with(42)

    def test_https_does_not_accidentally_enable_before_certificate(self):
        guide = (ROOT / "ops/billok/HTTPS-PREDEPLOY.md").read_text(encoding="utf-8")
        self.assertIn("billok-acme.conf", guide)
        self.assertIn("billok-https.conf", guide)
        self.assertIn("certbot certonly", guide)
        self.assertIn("nginx -t", guide)
        self.assertIn("certbot renew --dry-run", guide)
        self.assertIn("BILLOK_INTERNAL_PORT", guide)
        self.assertIn("NEXTAUTH_URL=https://billok.ru", guide)
        self.assertIn("не опубликован", guide.lower())
        self.assertNotIn("sudo docker compose up -d", guide)
        self.assertIn("8.11", guide)

    def test_proxy_qa_uses_shared_module_available_in_docker_context(self):
        # Docker deliberately excludes e2e, but Next checks scripts/*.mts.
        # Keep a single implementation usable by both smoke and E2E.
        ignore = (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
        self.assertIn("e2e", ignore)
        shared = ROOT / "scripts/qa-guest-browser-api.mjs"
        self.assertTrue(shared.is_file())
        self.assertIn("export async function verifyBrowserReceiptIsolation(", shared.read_text(encoding="utf-8"))
        for name in ("qa-private-proxy-smoke.mts", "qa-browser-view.mjs"):
            source = (ROOT / "scripts" / name).read_text(encoding="utf-8")
            self.assertIn("./qa-guest-browser-api.mjs", source)
            self.assertNotIn("../e2e/", source)
        wrapper = (ROOT / "e2e/guest-browser-api.mjs").read_text(encoding="utf-8")
        self.assertIn("export * from '../scripts/qa-guest-browser-api.mjs';", wrapper)

    def test_earlier_release_gates_not_bypassed(self):
        ci = (ROOT / ".github/workflows/billok-ci.yml").read_text(encoding="utf-8")
        self.assertIn("python3 scripts/test_billok_https_proxy.py", ci)
        self.assertNotIn("certbot certonly", ci)
        self.assertNotIn("systemctl reload nginx", ci)
        self.assertNotIn("docker compose up", ci)
        for name in ("auto-release.yml", "docker.yml", "promote-stable.yml"):
            release = (ROOT / ".github/workflows" / name).read_text(encoding="utf-8")
            self.assertIn("  workflow_dispatch:", release)
            trigger = release.split("\non:\n", 1)[1].split("\npermissions:\n", 1)[0]
            self.assertNotIn("  push:", trigger)


if __name__ == "__main__":
    unittest.main()
