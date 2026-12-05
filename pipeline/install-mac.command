#!/bin/bash
# One-time setup of the twice-weekly update on this Mac.
# Safe to run again: it refreshes the setup without duplicating anything.
set -u
HOME_DIR="$HOME/TimberlaneSearch"
REPO="$HOME_DIR/repo"
URL="https://github.com/mricheson32/timberlane-meeting-search.git"
LABEL="com.timberlanemeetingsearch.update"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
cd "$(dirname "$0")"
echo "Setting up the Timberlane Meeting Search update..."
echo

# 1. Developer tools (git and python3)
if ! xcode-select -p >/dev/null 2>&1; then
  echo "macOS needs its free developer tools first. A window will open: click Install."
  echo "When that finishes, double-click this file again."
  xcode-select --install; exit 1
fi

mkdir -p "$HOME_DIR"

# 2. yt-dlp
if [ ! -x "$HOME_DIR/yt-dlp" ]; then
  if [ -x "./tools/yt-dlp" ]; then cp "./tools/yt-dlp" "$HOME_DIR/yt-dlp"
  else curl -L --fail -o "$HOME_DIR/yt-dlp" https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos; fi
  chmod +x "$HOME_DIR/yt-dlp"
fi

# 3. GitHub token, saved in the macOS Keychain (never written to a file)
if ! printf "protocol=https\nhost=github.com\nusername=mricheson32\n\n" | git credential-osxkeychain get 2>/dev/null | grep -q password; then
  echo "Paste your GitHub token and press Return (the text stays hidden as you paste):"
  read -rs TOKEN; echo
  [ -z "$TOKEN" ] && { echo "No token entered. Run this file again when you have it."; exit 1; }
  printf "protocol=https\nhost=github.com\nusername=mricheson32\npassword=%s\n\n" "$TOKEN" | git credential-osxkeychain store
  unset TOKEN
  echo "Token saved in your Keychain."
fi
git config --global credential.helper osxkeychain

# 4. Local copy of the site's repository
if [ -d "$REPO/.git" ]; then git -C "$REPO" pull -q --rebase
else git clone -q "$URL" "$REPO" || { echo "Could not download the repository. Check the token and try again."; exit 1; }; fi
git -C "$REPO" config user.name "Michael Richeson"
git -C "$REPO" config user.email "mricheson32@users.noreply.github.com"
chmod +x "$REPO/pipeline/update.sh"

# 5. Schedule: Wednesdays and Fridays at 6:30 AM. If the Mac is asleep then, it runs on wake.
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$REPO/pipeline/update.sh</string></array>
  <key>StartCalendarInterval</key><array>
    <dict><key>Weekday</key><integer>3</integer><key>Hour</key><integer>6</integer><key>Minute</key><integer>30</integer></dict>
    <dict><key>Weekday</key><integer>5</integer><key>Hour</key><integer>6</integer><key>Minute</key><integer>30</integer></dict>
  </array>
  <key>StandardOutPath</key><string>$HOME_DIR/update.log</string>
  <key>StandardErrorPath</key><string>$HOME_DIR/update.log</string>
</dict></plist>
PLIST
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
launchctl bootstrap "gui/$(id -u)" "$PLIST" && echo "Scheduled: Wednesdays and Fridays at 6:30 AM."

# 6. First run now, so macOS can ask once for access to Chrome's saved Vimeo login.
echo
echo "Running the first update now. If macOS asks to use \"Chrome Safe Storage\","
echo "enter your Mac password and click Always Allow, so future runs work unattended."
echo
bash "$REPO/pipeline/update.sh" 2>&1 | tee -a "$HOME_DIR/update.log"
echo
echo "Setup complete. The log lives at ~/TimberlaneSearch/update.log. You can close this window."
