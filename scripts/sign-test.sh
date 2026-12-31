#!/bin/sh
set -eu
umask 077
tools="$ANDROID_HOME/build-tools/37.0.0"
signer="$tools/apksigner"
cd /tmp
export STORE_PASSWORD
STORE_PASSWORD=$(tr -d '\r\n')
test -n "$STORE_PASSWORD"
"$tools/aapt" dump badging /out/unsigned.apk > badging
grep -q "^package: name='app.rideos.indoor.test'" badging
if grep -q '^application-debuggable' badging; then exit 1; fi
code=$(sed -n "s/^package: .*versionCode='\([0-9]*\)'.*/\1/p" badging)
version=$(sed -n "s/^package: .*versionName='\([0-9.]*\)'.*/\1/p" badging)
test "$code" -gt 1005001
test -n "$version"
apk="RideOS-Test-$version-$code.apk"
test ! -e "/out/$apk"

# The legacy Test certificate must match the installed v1.5.0 debug APK.
old=2719270c6f9ec46c2a80c7540d426f773d42e151fba09c06c447cb6df90c98f8
digest() {
    keytool -exportcert -keystore "$1" -alias "$2" -storepass:env "$3" -file cert.der >/dev/null
    sha256sum cert.der | cut -d' ' -f1
}
export LEGACY_PASSWORD=android
test "$(digest /keys/legacy.keystore androiddebugkey LEGACY_PASSWORD)" = "$old"
new=$(digest /keys/release.p12 rideos-test STORE_PASSWORD)
test "$new" = 0327f9bdce24d95771255e98d500e7fc19c9737c19119f05ad742935d7a8f2b9 || { echo "Unexpected RideOS Test release certificate" >&2; exit 1; }
cp /keys/test.lineage lineage
"$tools/zipalign" -P 16 -f 4 /out/unsigned.apk aligned.apk
"$signer" sign --v4-signing-enabled false --rotation-min-sdk-version 28 --lineage lineage \
    --ks /keys/legacy.keystore --ks-key-alias androiddebugkey --ks-pass env:LEGACY_PASSWORD \
    --next-signer --ks /keys/release.p12 --ks-key-alias rideos-test --ks-pass env:STORE_PASSWORD \
    --out signed.apk aligned.apk
"$tools/zipalign" -c -P 16 4 signed.apk
"$signer" verify --verbose signed.apk
for sdk in 26 28 37; do
    "$signer" verify --min-sdk-version "$sdk" --max-sdk-version "$sdk" --print-certs signed.apk > report
    expected="$new"
    if test "$sdk" = 26; then expected="$old"; fi
    grep -i "certificate SHA-256 digest: $expected" report
done
cp lineage /out/test.lineage
cp signed.apk "/out/$apk"
cd /out
sha256sum "$apk" > "$apk.sha256"
echo "Verified $apk"
