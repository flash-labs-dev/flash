<p align="center">
  <img src="docs/banner/banner.png" alt="Flash. Game clipper for Windows and Linux. Free, open source, beta." width="100%">
</p>

<p align="center">
  <a href="https://github.com/flash-labs-dev/flash/releases/download/v0.1.0-beta.9/Flash-Setup-0.1.0-beta.9.exe"><img src="docs/banner/btn-windows.png" alt="Download Flash for Windows (installer, .exe)" width="400"></a>
  &nbsp;
  <a href="https://github.com/flash-labs-dev/flash/releases/download/v0.1.0-beta.9/Flash-0.1.0-beta.9.AppImage"><img src="docs/banner/btn-linux.png" alt="Download Flash for Linux (AppImage, experimental)" width="400"></a>
</p>

<p align="center">
  <a href="https://github.com/flash-labs-dev/flash/releases/tag/v0.1.0-beta.9">All downloads and notes</a>
</p>

<p align="center"><sub>Windows will warn that the installer is unsigned. Click <b>More info</b>, then <b>Run anyway</b>.</sub></p>

# Flash

Flash is a lightweight game clipper. It records in the background, and when something good happens you press a hotkey and the last seconds are saved as a clip. It has a built-in editor and a clip library, and is made to stay out of the way of your game.

This is an early beta. Expect rough edges, and please tell me about them (see Feedback below).

## What you get

- **Instant replay:** press **F8** to save the last moments, **Shift+F8** for a short clip, **F9** for a screenshot. All can be changed in Settings.
- **Records only while a game is open.** Turn on **Always record** if you want it all the time.
- **Editor and library:** trim, adjust each audio track, search, star and tag your clips.
- **Share links** that expire after 7 days.
- **Voice commands** on Windows: say "flash clip that".
- **End-of-match recap** card for supported games.

## Install on Windows

1. Go to the [Releases page](../../releases) and download `Flash-Setup-...exe` from the newest release.
2. Run it. The installer is **not code-signed yet**, so Windows SmartScreen will show a blue "Windows protected your PC" box. That is expected for any unsigned app.
3. Click **More info**, then click **Run anyway**.
4. Flash installs for your user account only, so it does not ask for admin rights.

Some antivirus programs are also cautious about unsigned installers. The full source is in this repository if you want to check it or build it yourself.

## Install on Linux (experimental)

The Linux build is an AppImage on the Releases page. It builds and passes its automated checks, but it has had very little testing on real hardware. It records the screen through PipeWire and the XDG desktop portal, so use a Wayland session on a current distribution such as Ubuntu or Fedora. X11 sessions are not supported yet: Flash has no X11 capture of its own, so on X11 it can record only if your desktop's portal offers screen capture there, and that is untested. If it breaks, that is useful to know: please send feedback and include your distribution and desktop.

A separate Linux build is also published as [Flash for Linux 0.2.0](../../releases/tag/linux-0.2.0).

```bash
chmod +x Flash-*.AppImage
./Flash-*.AppImage
```

## Feedback

Bug reports and ideas are welcome: [open an issue](../../issues) or use the **Feedback** button in the app. The button sends your message, the Flash version, your operating system and, only if you add one, a reply contact. Flash's log is included only if you tick **Attach Flash logs**, or if you turn on **Send logs after a crash** (off by default). Your user folder and account name are removed from logs first.

## Game detection

Flash recognises games from a built-in list. On Windows you can turn on **Help improve game detection** in Settings > Games (it is off by default). With it on, when a program Flash does not recognise looks like a game for at least a minute (installed by a game store, or fullscreen with a game engine's files beside it; apps built on Chromium or Electron, like Claude, ChatGPT or Discord, are never asked about), Flash asks "Is this a game?" after you close it, with Yes and No. Yes teaches Flash that game on your PC and sends two things: the program's file name (like `Game.exe`) and the product name stored in that file. No folder path, window title, account name or anything that identifies you or your PC is sent. Each report includes a one-way code so the same PC counts once per game; it is different for every game, so two reports from one PC cannot be linked. Your IP address is used only to limit how often reports can be sent and is never stored. A game is only considered for the built-in list after several PCs say yes, and every addition is checked by hand.

## Build from source

You need Node 24 and pnpm 11. On Linux, see `.github/workflows/build.yml` for the native dependencies.

```bash
pnpm install
pnpm --filter @flash/capture run build
pnpm --filter @flash/desktop dev
```

## License

MIT, see [LICENSE](LICENSE). Third-party components are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
