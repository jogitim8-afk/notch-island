# Notch Island v1

A Dynamic Island and taskbar for Windows, with **Jonny**, a voice assistant you can talk to.

## What it does

- **Island** at the top of the screen: now playing (with a music animation that moves to the song), clipboard history, a file shelf, widgets (animated day, weather, focus timer, PC stats, reminders) and an Agents tab for Claude Code sessions.
- **Jonny**, a voice assistant (Gemini Live). Say "Hey Jonny", or press the hotkey. He can open apps, control music and volume, set reminders, search, and use your screen. Music fades down while you talk.
- **Taskbar** with Start, pinned and open apps with live previews, quick settings (Wi-Fi, Bluetooth, sound output, power mode), calendar and clock.
- **Make it yours**: voice, name, personality, glass or solid look, accent colour, sizes, Start logo, music animation, laptop options.

## Run it

You need Windows 10/11, [Node.js](https://nodejs.org) and a free Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey).

```
npm install
npm start
```

The first-run setup asks for your key. It's stored encrypted on your PC and never leaves it except to talk to Gemini.

## Notes

- Settings live in `%APPDATA%\notch-island`.
- Windows' own taskbar is hidden while it runs and comes back when you quit.
- Anything that deletes, sends or buys asks you to confirm out loud first.
