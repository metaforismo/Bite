#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ -n "${BITE_DERIVED_DATA_PATH:-}" ]]; then
  DERIVED_DATA="$BITE_DERIVED_DATA_PATH"
elif [[ -n "${RUNNER_TEMP:-}" ]]; then
  DERIVED_DATA="$RUNNER_TEMP/BiteDerivedData"
else
  DERIVED_DATA="$ROOT/DerivedData/CI"
fi

DEVICE_NAME="$(xcrun simctl list devices available -j | ruby -rjson -e '
  devices = JSON.parse(STDIN.read).fetch("devices")
  ios_runtimes = devices.keys.grep(/SimRuntime\.iOS-26-/).sort.reverse
  abort "No iOS 26 simulator runtime is installed" if ios_runtimes.empty?
  iphone = ios_runtimes.lazy.map { |runtime| devices.fetch(runtime) }.flat_map(&:itself)
    .find { |device| device["name"].start_with?("iPhone") && device["isAvailable"] }
  abort "No available iPhone simulator is installed" unless iphone
  puts iphone.fetch("name")
')"
DESTINATION="platform=iOS Simulator,name=$DEVICE_NAME,OS=latest"

xcodebuild \
  -project Bite.xcodeproj \
  -scheme Bite \
  -configuration Debug \
  -destination "$DESTINATION" \
  -derivedDataPath "$DERIVED_DATA" \
  -skipPackagePluginValidation \
  CODE_SIGNING_ALLOWED=NO \
  build-for-testing

xcodebuild \
  -project Bite.xcodeproj \
  -scheme Bite \
  -configuration Debug \
  -destination "$DESTINATION" \
  -derivedDataPath "$DERIVED_DATA" \
  -skipPackagePluginValidation \
  CODE_SIGNING_ALLOWED=NO \
  test-without-building \
  -only-testing:BiteTests

# UI tests need an installable, ad-hoc-signed simulator app. Run the two
# deterministic accessibility journeys explicitly; launch performance remains
# a developer benchmark rather than a merge gate.
xcodebuild \
  -project Bite.xcodeproj \
  -scheme Bite \
  -configuration Debug \
  -destination "$DESTINATION" \
  -derivedDataPath "$DERIVED_DATA" \
  -skipPackagePluginValidation \
  test \
  -only-testing:BiteUITests/BiteUITests/testPrimaryTabsAreReachableAndSelected \
  -only-testing:BiteUITests/BiteUITests/testGoogleHealthSettingsFlowAtAccessibilityTextSize

xcodebuild \
  -project Bite.xcodeproj \
  -scheme Bite \
  -configuration Release \
  -destination "generic/platform=iOS Simulator" \
  -derivedDataPath "$DERIVED_DATA" \
  -skipPackagePluginValidation \
  CODE_SIGNING_ALLOWED=NO \
  build
