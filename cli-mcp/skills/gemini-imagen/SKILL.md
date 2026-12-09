---
name: gemini-imagen
description: Generate images with Gemini from the command line, using the user's Antigravity account pool. Use when the user names gemini-imagen, or asks to create an image or a variation of a reference image with Gemini.
---

# Gemini Imagen

Run in PowerShell, with every path quoted:

```powershell
& "{{CLI}}" "description of the image" -o "C:\output\folder" --json
```

- `-a 16:9` aspect ratio, `-n 3` several images (1-8), `-r "ref.png"` reference image (repeatable, up to 3), `--name file` output name.
- One image is one job and usually takes 30 to 90 seconds; use a command timeout of at least 10 minutes.
- Each image uses the user's quota. Make only as many as asked for.
- The command needs network access and writes under the user profile; if a sandbox blocks it, ask the user to allow it.
- Read the JSON: report `error` entries, and open the output image to check it before saying it is done.
- `watermark` says whether the local post-processor found one; `note` says when it was skipped.
