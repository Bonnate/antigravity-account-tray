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
- Read the JSON: report `error` entries, and open the output image to check it before saying it is done. Each result names the `account` that made it and how often it switched (`accountSwitches`). `pool` shows how many accounts are ready, busy or cooling down and the lowest 5-hour limit left; say so when the pool is low or empty. If an account's image-model quota is used up the command retries on the other accounts; when all are used up the result has `error_code: quota_exhausted` and `quota_reset_at` (do not retry before that time; tell the user). The command stops at once, with a clear message, when every account is switched off or signed out.
- The Google watermark is removed automatically from every result when the local imagen-helper is installed (add `--no-clean` to keep the original). `watermark` says whether one was found and removed; `note` says when the cleaner was skipped. Never claim removal when `watermark` is false.
- To clean images or mp4 videos that already exist, run `& "{{CLI}}" clean "C:\path\file.png"` (several files allowed; the file is overwritten in place, so only do it for media the user made or names). The invisible SynthID mark is not touched.
