# Crispr course portal

A library for the question papers and course material of a college. Students upload, the computer checks, a moderator decides, everybody finds it.

![A moderator looks at an uploaded paper, and the library on a phone. All files in the picture are invented.](docs/review.png)

## What it does

- **Upload** PDFs, photos, Word and PowerPoint files. The portal reads the top of a question paper and suggests course, exam and year. A file with several papers is cut into single ones, and the student can correct the cuts.
- **Check** every file before a person sees it: virus scan, real file type, empty pages, how readable a scan is, words that may be offensive, copies of what is already there.
- **Rebuild** every PDF and photo as a clean A4 file: no scripts, no hidden data such as the place where a photo was taken. The name and a quote the student chose stand at the bottom of each page.
- **Review** side by side with what is already published. Nobody can approve their own upload.
- **Find** by course, semester, year, or a search that forgives spelling mistakes. Papers and course material have two separate sides. There is also a grade calculator that keeps all numbers in the browser.
- **Forget.** When an account is deleted, unpublished files go. Published PDFs are printed again without name and student ID, names leave the comments and properties of Word and PowerPoint files, and the original of a PDF is deleted once the new copy was checked.

## Try it on a laptop

You need Linux, Podman, Python 3, curl and openssl, about 2 GB of free memory and 3 GB of disk. The first start downloads and builds for some minutes.

```sh
deploy/test/try.sh start        # then open http://localhost:18100
deploy/test/try-fill.py         # optional: publishes three sample files
```

The sign-in page offers a student, a teacher and a moderator. Invented files to upload are in `deploy/test/samples`: a typed paper, a scan, a photo, two papers in one file, one that is too blurry, one that is empty. `deploy/test/try.sh delete student` shows what happens when a person is deleted. `deploy/test/try.sh remove` deletes everything again.

## How it works

```
browser ── web (Node, Fastify) ── PostgreSQL        people, courses, decisions, outgoing events
             │        └────────── Garage (S3)       quarantine and published files
             └─ RabbitMQ ── workers (Python) ── ClamAV
```

- **The web app** renders the pages on the server and answers a small API. It keeps nothing in memory that matters.
- **The workers** open every file in a child process with no network, little memory and a time limit, because an uploaded file can be hostile. A file is copied to the published side only when a moderator approves it.
- **Nothing is lost quietly.** Events are written in the same database transaction as the change and sent afterwards. A file that cannot be scanned now waits and is tried again.
- **Sign-in** uses any OpenID Connect provider that puts a `roles` claim into its tokens (`student`, `teacher`, `moderator`) and says with `acr` = `urn:crisper:mfa` that a second factor was used. Moderators need that second factor.
- **At a real address the app refuses to start** without https, virus scan, second factor and required sign-in, or with one of the stand-ins used for tests.

The portal is one app of a platform. It tells the others about uploads, and hears from the sign-in service when a person is deleted. Both are JSON events ([`contracts/events`](contracts/events)). A token ledger is optional (`LEDGER_MODE=off`).

## Use it for your college

The courses in this repository are an example with six engineering branches. The form of a student ID, the mail domain and the name of the college are settings; courses and syllabus go into the database. See *YOUR COLLEGE* in [`RUNBOOK.txt`](RUNBOOK.txt), which also explains installation, backup and restore.

Share only what you may share: question papers and books can be protected by copyright.

## Tests

```sh
npm ci && npm run typecheck && npm test                        # without a database the larger tests are skipped
pip install -e './workers[dev]' && (cd workers && pytest)      # needs tesseract and the fonts named in workers/Dockerfile
```

With an empty PostgreSQL and a RabbitMQ all tests run; [`.github/workflows/ci.yml`](.github/workflows/ci.yml) shows how. A job started by hand installs everything on an empty machine from the runbook, uses it, deletes it and restores it from the backup.

## What is not done

- It has not run for real users yet.
- Readers cannot report a published file, and there is no button to take one down.
- Word and PowerPoint files are published as they were uploaded, without the clean rebuild PDFs get.
- Notes in a PDF whose app stored no drawing for them are lost in the rebuild.
- Names inside a file that is embedded in a Word or PowerPoint file stay when an account is deleted.
- Branches are fixed in the code. Uploads in the browser end at 50 MB (a setting), and videos can only be linked.
- The sign-in service, the ledger and the other apps are separate projects; the tests use stand-ins.
- The pages are in English only and use the look of the club.

How to report a security problem: [`SECURITY.md`](SECURITY.md).

## Who made it

A project by [garg-ashmit](https://github.com/garg-ashmit) for the student club CRISPR. Old question papers were spread over chats and personal drives, often blurry or twice; this puts them in one place, checked by a person.

## Licence

[MIT](LICENSE), with two exceptions: the logo belongs to the student club CRISPR and is not under MIT, and the font Montserrat keeps its own licence, the SIL Open Font License. See [NOTICE](NOTICE).
