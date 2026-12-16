#!/usr/bin/env bash
# Brings up the real WooCommerce lab (lab/compose.yml) and seeds a fictional store.
# CI only (needs Docker). Writes lab/out/stack.json (versions, product IDs) and lab/out/inputs.env.
#   WC_VERSION=latest bash lab/setup.sh
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p out

dc() { docker compose -f compose.yml "$@"; }
wp() { dc run --rm -T cli php -d memory_limit=1G /usr/local/bin/wp "$@"; }

dc up -d --wait db
dc up -d php nginx

echo "Waiting for the WordPress files and wp-config.php"
for _ in $(seq 1 60); do
  dc exec -T php test -f /var/www/html/wp-config.php && break
  sleep 2
done
dc exec -T php test -f /var/www/html/wp-config.php

wp core install --url=http://127.0.0.1:10520 --title='Fictional Store (CI lab)' \
  --admin_user=lab-admin --admin_password="$(openssl rand -hex 16)" --admin_email=admin@example.test --skip-email
wp rewrite structure '/%postname%/' --hard

if [ "${WC_VERSION:-latest}" = latest ]; then
  wp plugin install woocommerce --activate
else
  wp plugin install woocommerce --version="$WC_VERSION" --activate
fi

# Store setup without the onboarding wizard. "Coming soon" mode would hide the shop from anonymous visitors.
wp option update woocommerce_coming_soon no
wp option update woocommerce_store_pages_only no
wp option update woocommerce_onboarding_profile '{"skipped":true}' --format=json
wp option update woocommerce_currency USD
wp option update woocommerce_cart_redirect_after_add no
wp wc tool run install_pages --user=1 >/dev/null

# Classic shortcodes render cart contents server-side, which is what a page cache stores.
# (The Cart/Checkout blocks fetch the cart from the Store API, which is checked separately.)
cart_id=$(wp option get woocommerce_cart_page_id)
checkout_id=$(wp option get woocommerce_checkout_page_id)
wp post update "$cart_id" --post_content='<!-- wp:shortcode -->[woocommerce_cart]<!-- /wp:shortcode -->'
wp post update "$checkout_id" --post_content='<!-- wp:shortcode -->[woocommerce_checkout]<!-- /wp:shortcode -->'

mug=$(wp wc product create --name='Fictional Mug' --slug=fictional-mug --regular_price=12.00 --user=1 --porcelain)
tote=$(wp wc product create --name='Fictional Tote' --slug=fictional-tote --regular_price=18.00 --user=1 --porcelain)

# A fictional customer for the real WooCommerce login form journey. The password only exists on this runner.
customer_pass=$(openssl rand -hex 16)
wp user create fictional-alex alex@example.test --role=customer --user_pass="$customer_pass" --display_name='Fictional Alex' >/dev/null

wp rewrite flush --hard
dc restart nginx >/dev/null

wp_version=$(wp core version)
wc_version=$(wp plugin get woocommerce --field=version)
php_version=$(dc exec -T php php -r 'echo PHP_VERSION;')
nginx_version=$(dc exec -T nginx nginx -v 2>&1 | sed 's#.*nginx/##')
mariadb_version=$(dc exec -T db mariadb --version | sed -E 's/.*(Distrib |from )([0-9.]+).*/\2/' | head -c 20)

cat > out/stack.json <<JSON
{
  "wordpress": "$wp_version",
  "woocommerce": "$wc_version",
  "php": "$php_version",
  "nginx": "$nginx_version",
  "mariadb": "$mariadb_version",
  "products": { "Fictional Mug": $mug, "Fictional Tote": $tote },
  "cartPage": "classic shortcode",
  "correct": "http://127.0.0.1:10520",
  "leaky": "http://127.0.0.1:10521"
}
JSON

{
  echo "MUG_ID=$mug"
  echo "TOTE_ID=$tote"
  echo "CUSTOMER_PASS=$customer_pass"
} > out/inputs.env

echo "Smoke test (anonymous shop page twice on each port):"
for port in 10520 10521; do
  for _ in 1 2; do
    curl -s -o /dev/null -D - "http://127.0.0.1:$port/shop/" | grep -iE '^(HTTP/|x-fastcgi-cache)' || true
  done
done
# Start the checks from a cold cache.
dc exec -T nginx sh -c 'rm -rf /var/cache/nginx/correct/* /var/cache/nginx/leaky/*'
dc restart nginx >/dev/null
for _ in $(seq 1 30); do curl -sf -o /dev/null http://127.0.0.1:10520/wp-login.php && break; sleep 1; done
cat out/stack.json
