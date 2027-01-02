# Earworm

A multiplayer guess-the-song game. Everyone brings their music (Spotify, Deezer, copy-paste or their own files), the game blends it, and you race to name each song.

- **Live rooms:** create a room, send the invite link, and everyone hears the same song at the same time.
- **Your music:**
  - **Search:** type a song, artist, album or playlist and click "+ Add". It searches Deezer; no login needed.
  - **Links:** paste a Deezer link (profile, playlist, album, artist, song) or a Spotify one (public playlist, song) in the same box. A Spotify playlist is read with the login of anyone in the room, so one logged-in player is enough.
  - **Spotify:** log in and pick playlists or Liked Songs. Premium plays the **full song**.
  - **Deezer:** paste your profile link to add your Loved tracks and playlists. No login needed.
  - **Copy-paste:** in the Spotify app on a computer, open a list, press Ctrl+A then Ctrl+C, and paste. No login needed.
  - **Files:** music videos (.mp4) and songs (.m4a, .mp3…) from your device. Only a 30-second clip of each is sent to the game.
- **↻ Refresh:** made a playlist on Spotify or Deezer while in the room? Refresh reads your lists again: new playlists show up, picked ones get their new size.
- **Leave songs out:** open any of your lists (**Songs**) and untick the songs you don't want in the game.
- **Fair blend:** every player gets the same number of rounds (10 rounds, 2 players → 5 each), drawn at random and mixed.
- **Tricky choices:** the wrong answers come from the same album or artist. The host picks 2, 4 or 6 answers per song; everyone sees the host's settings, but only the host can change them. Option **Shared artists only**: the answers show only the artists they all have, so a featured artist on one gives nothing away.
- **Speed round (option):** hear only 1, 3 or 5 seconds of each song, twice, then the whole clip at the answer.
- **Only songs in common (option):** a game made only of songs at least two players have.
- **Whose music (option):** play only one player's songs; everyone still guesses.
- **If someone runs out of songs (option):** with too few songs for their share, the others play more, the game stops there, or their songs come back in a new random order.
- **Reactions:** send an emoji once you've answered, or at the answer; it floats up everyone's screen, also for players still guessing. Each song offers 8 picked at random from every emoji Windows can draw (1,647).
- **Liked songs:** when a player saves a song to their Spotify Liked Songs or Deezer favourites, a banner tells everyone.
- **Chat:** talk with the room before the game (in the lobby) and during it (the box at the bottom right, which you can hide).
- **Japanese translated:** Japanese titles in romaji and artists' names in English. Each player chooses for themselves (lobby switch, or **あ → Romaji** in game); on by default and remembered.
- **Tonight's scoreboard:** points add up over every game played in the room; the host ends the night to crown the champion, with a **Best of the night** (fastest answer, longest streak, hardest song… over every game).
- **End game:** the host can stop a game at any point and go back to the lobby (asked twice). A game ended early doesn't count on tonight's scoreboard.

## Play (Windows)

### The easy way: Earworm.exe

1. Download **Earworm.exe**, a single file of about 90 MB. Nothing else to install.
2. Double-click it.
3. Press **1** for a local link (only your computer) or **2** for a public link your friends can join from anywhere.

Windows may say "Windows protected your PC", because the exe isn't signed. Click **More info → Run anyway**. The first public link downloads Cloudflare's free tunnel tool, which takes a minute. The game keeps its settings in `%LOCALAPPDATA%\Earworm`.

To make the exe yourself (from the source, with Node.js installed): `npm install`, then `npm run build:exe`. The result is in `dist\Earworm.exe`.

### From the source

1. Install **Node.js** (LTS) from <https://nodejs.org>.
2. Download this repository (green **Code** button → **Download ZIP**, then unzip it, or `git clone`).
3. Double-click **`Start Earworm.cmd`**.

The first launch installs what the game needs. It asks the same question (1 local, 2 public); the first public link downloads Cloudflare's free tunnel tool, which takes a minute.

### Then

The window then shows two links:

- **You play here:** `http://127.0.0.1:3000` (it opens in your browser).
- **Friends join here:** a public `https://….trycloudflare.com` link. In a room, **Copy invite link** gives the right one.
- **Backup link:** when Cloudflare refuses a new link (it only gives so many in a row) or its link isn't working after 40 seconds, Earworm offers one from [Tunnelmole](https://tunnelmole.com), also free and without an account. It asks first, because that link contains your internet (IP) address: only give it to people you know. Answers take about half a second longer to travel. To use it straight away: `Earworm.exe --backup`.

Keep the window open while you play. Close it, or press Ctrl+C, to stop.

macOS / Linux: run `./start.sh`. It asks the same question; add `--local` or `--public` to skip it.

## Spotify setup (once)

Spotify only allows "Log in with Spotify" for a registered app. Its **Client ID** is stored in `config.json`, which is committed, so a fresh download is ready to go. It isn't a secret: it appears in every Spotify login link, and this game uses no client secret.

To use your own Spotify app instead, empty `spotifyClientId` in `config.json`. Your browser then shows a setup page that walks you through it:

1. Create an app at <https://developer.spotify.com/dashboard>, and tick **Web API** and **Web Playback SDK**.
2. Add the **Redirect URIs** the page shows.
3. Add your friends' Spotify emails under **User Management**. Spotify allows only 5 users in this mode.
4. Paste the Client ID. The page saves it to `config.json`.

Friends who aren't on the list can still play with the search box, links to their public Spotify playlists (several can be pasted at once; they're read with the login of anyone in the room who has one), Deezer or copy-paste. The game tells them so when their login is refused.

### One login address for every launch

The friends link changes on every launch, but Spotify only sends people back to addresses registered in the dashboard. So every login goes through one fixed page, `docs/callback/index.html`, served by GitHub Pages at `https://lilahkc.github.io/Earworm/callback/` (`spotifyRelay` in `config.json`). The page sends each player back to the game they came from. Register that address once as a Redirect URI and never touch the dashboard again.

How it works and what it allows: the game's address travels in the login's `state`. The relay page only forwards to Earworm-style addresses (`*.trycloudflare.com`, `*.tunnelmole.net`, `*.onrender.com`, `127.0.0.1`), and the game finishes the login with a secret only it holds (PKCE). Because the relay page is public, someone could build their own tunnel and trick a player on your list into logging in through it. To turn the relay off, empty `spotifyRelay`; each address then has to be registered itself.

### Log in once

Players log in to Spotify once; after that, opening the host's link logs them in by itself, even though the link is new at every launch. Players without Spotify get the same for their name, their Deezer music (profile, ticked lists and single songs) and their Spotify playlist links: next time they open the link, both are back.

- The relay's address never changes, so it keeps one random secret per browser. At login it gives the host a key derived from it (`HMAC(secret, host id)`), and the host keeps that player's Spotify login under a hash of the key, in its save folder (`%LOCALAPPDATA%\Earworm\.data\remembered.json`, or `~/.local/share/Earworm/.data` on macOS and Linux). The exe and the source version share it.
- The game page takes a quick detour through `docs/remember/` once per browser tab, which returns the same key (making the browser's secret on a first visit), and the host restores what it kept under it. The detour only happens when the page is reachable.
- The host id is the host's public key, and the host signs every game address it sends to the relay. The relay only hands a key to an address the host signed, so another game can't collect keys meant for this host.
- Songs from files are kept too (their 30-second clips), and come back by themselves. When a browser isn't recognised (private window, cleared data, another browser), **Bring back my songs** in the Files tab adds the ones saved under the player's name. Anyone who types that name can do it. Clips no remembered player has are deleted after 90 days.
- "Log out" forgets the player's Spotify login on that host, and "Remove all Deezer music" forgets their Deezer music. Logins unused for 90 days are forgotten. Whoever runs the host keeps its players' Spotify logins on their computer: only remember people who trust the host.

## Who hears what

| Player | Hears |
| --- | --- |
| Spotify Premium, computer browser | the full song |
| Deezer account + the Earworm extension, computer browser | the full song, in their deezer.com tab |
| Spotify Premium, phone browser | the full song, once "Try full songs" worked on that phone; otherwise a 30-second clip |
| No Premium, Deezer without the extension, copy-paste | a 30-second clip |

If anyone in the room hears clips, everyone does: a clip is its own part of the song, so it's the only way the whole room hears the same thing at the same time.

### Full songs with Deezer

Deezer doesn't let other sites play its songs (only 30-second clips) and no longer registers new apps, so the `extension/` folder is a small browser extension (Chrome, Edge, Brave) that plays each round in the player's own deezer.com tab, logged in to their own account:

- During the countdown it loads the song at the round's point, muted then paused; at the start time the game page starts it, then checks the position and corrects it, like Spotify.
- It uses Deezer's own web player (`window.dzPlayer`), which isn't a public API: a Deezer update can break it. When a round doesn't start, that player hears the clip instead.
- While a game runs, the Deezer tab's title is hidden (it would show the song).
- With it on, the ♡ button after each answer saves the song to the player's Deezer **Favourite tracks** (instead of Spotify's Liked Songs), through deezer.com's own site API in their tab. Songs from Spotify or files are looked up on Deezer first. Needs version 1.1 of the extension.
- Install: download `Earworm-Deezer.zip` from the release, unzip it, open `chrome://extensions`, turn on Developer mode, "Load unpacked". Then "Turn on" in the Deezer box of the game.

## Develop

```bash
npm install
npm test          # unit tests + full multiplayer games over real sockets (needs internet)
npm run host      # same as Start Earworm.cmd
npm start         # server only, http://127.0.0.1:3000
```

| File | What it does |
| --- | --- |
| `server.js` | Express + Socket.IO, sessions, Spotify login, host-only setup |
| `lib/room.js` | Room state machine, reading everyone's music, rounds, scoring, removing players |
| `lib/blend.js` | Equal share of rounds per player, random and mixed; what happens when someone runs out of songs |
| `lib/spotify.js` | Spotify login (PKCE), playlists / liked songs sampling, pasted-song look-up |
| `lib/remember.js` | Remembered logins: the host's key pair and the players it remembers |
| `lib/deezer.js` | 30-second clips, Deezer profiles/playlists, artist songs, public song-link look-up |
| `lib/names.js` | Japanese artist names in English (MusicBrainz, kana romanization) |
| `lib/localsongs.js` | Songs from players' own files: the uploaded 30-second clips and covers, kept in the save folder and served from `/media/` |
| `public/localfiles.js` | The Files tab's work in the browser: tags (MP4/M4A, MP3), cutting the 30-second clip, the cover |
| `public/` | The game page (vanilla JS), visual effects, Spotify web player |
| `docs/` | GitHub Pages: the fixed Spotify login relay (`docs/callback/`) and the "log in once" page (`docs/remember/`) |
| `extension/` | Browser extension: full songs for Deezer players, in their own deezer.com tab |
| `lib/backuplink.js` | The backup public link (Tunnelmole), and what keeps visitors apart from the host |
| `scripts/launch.js` | One-click host: dependencies, tunnel, server, browser (also the exe's entry point) |
| `scripts/build-exe.js` | Builds `dist/Earworm.exe` (Node single executable with the game embedded) |
| `lib/saves.js` | Adds the saves the source version kept in the project folder to the shared save folder, once |
| `lib/paths.js` | Where game files and settings live (project folder, or `%LOCALAPPDATA%\Earworm` for the exe) |
