#!/usr/bin/env bash
# Shared check for native Nginx and Docker Caddy smoke runs.
# Callers provide web (verified TLS), expect and fail. Only public, fixed asset URLs are requested.
assert_mail_brand_assets() {
    local asset_origin=$1 asset_work=$2 asset kind policy status checkout
    checkout=$(dirname "$(realpath -- "${BASH_SOURCE[0]}")")/../..
    for asset in \
        fonts/inter-{400,600,700}-v2026101502.woff2 \
        brand/readypackets-horizontal-{light,dark}-500x150-v2026101502.png \
        fonts/{inter-400.woff2,LICENSE.txt} \
        brand/readypackets-horizontal-light-600x180-v2026101502.png; do
        status=$(web -D "$asset_work/mail-brand.headers" -o "$asset_work/mail-brand.body" -w '%{http_code}' \
            -H 'Origin: https://webmail.example.test' "$asset_origin/$asset")
        expect "$asset status" "$status" 200
        cmp -s "$checkout/client/public/$asset" "$asset_work/mail-brand.body" || fail "$asset public bytes differ from source"
        case $asset in
            fonts/*-v2026101502.woff2) kind=font; policy=cross-origin ;;
            brand/*-500x150-v2026101502.png) kind=logo; policy=cross-origin ;;
            *) kind=other; policy=same-origin ;;
        esac
        grep -Eqi "^cross-origin-resource-policy: ${policy}[[:space:]]*$" "$asset_work/mail-brand.headers" ||
            fail "$asset has the wrong resource policy"
        if [[ $asset == *-v2026101502.* ]]; then
            grep -Eqi '^cache-control: public, max-age=31536000, immutable[[:space:]]*$' "$asset_work/mail-brand.headers" ||
                fail "$asset is not immutable"
        else
            grep -Eqi '^cache-control: no-cache[[:space:]]*$' "$asset_work/mail-brand.headers" || fail "$asset does not revalidate"
        fi
        if [[ $kind == font ]]; then
            grep -Eqi '^access-control-allow-origin: \*[[:space:]]*$' "$asset_work/mail-brand.headers" || fail "$asset does not allow font loads"
            grep -Eqi '^content-type: font/woff2[[:space:]]*$' "$asset_work/mail-brand.headers" || fail "$asset is not served as WOFF2"
        else
            ! grep -qi '^access-control-allow-origin:' "$asset_work/mail-brand.headers" || fail "$asset unexpectedly allows CORS"
        fi
    done
}
