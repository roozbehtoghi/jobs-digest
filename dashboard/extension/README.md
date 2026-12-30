# JobMaster Autofill

A Chrome extension that fills in job application forms from your own JobMaster. It works on **Greenhouse, Lever and Ashby**, also when a company embeds them in its own site. On other career pages, click the icon and it tries its best.

Every job can be tailored to, also one that is not in your JobMaster: the panel reads the ad from the page, or from the job's own page if you are already on the form, and asks you to paste it if it can't find it. The CV in your JobMaster is the only one it needs.

It attaches your tailored CV and cover letter, fills in your details, answers the questions it can prove from your CV or your saved answers, and drafts the open ones. You check the form and press Submit. **The extension never submits.** When the application has gone out, the job moves to *Applied* in your JobMaster.

## Install

1. In your JobMaster, open **CV & applications** and press **Download for Chrome**. The same zip is on the [releases page](../../../../releases). Unpack it.
2. Open `chrome://extensions`, switch on **Developer mode** (top right), press **Load unpacked** and choose the folder `jobmaster-autofill`. Keep the folder: Chrome reads it from there.
3. Pin the icon. Open your own JobMaster, sign in, click the icon on that page and press **Connect**.
4. Fill in your standard answers once: notice period, salary, where you may work without a visa.

The panel tells you when there is a new version. Download it, replace the folder and press the reload arrow on the extension's card. Your settings stay.

Every JobMaster works, whatever its address and login: a password, Cloudflare Access or Google's Identity-Aware Proxy. Nothing about the owner is in the code. It connects to the page you are signed in on, so an entry page that forwards you elsewhere is fine too. The JobMaster must be recent enough to have the `/app/autofill` pages.

## Use

Press **Open ad** in JobMaster, click through LinkedIn, Indeed or Arbeitnow to the form, and press **Fill with JobMaster**. The extension remembers which job you came from. If it isn't sure, it asks.

Found a job somewhere else? Open it, click the JobMaster icon and press **Tailor CV and letter**. On a portal it doesn't fill in, download both PDFs from the panel. **Check** shows the ad it will use, and you can correct it. A job you tailored to before is recognised, so you don't pay twice.

| Colour | Meaning |
|---|---|
| Green | Filled in from your details, saved answers or CV |
| Amber | Read it: a text the AI wrote, or an answer that depends on something, such as a visa |
| Red | Needs you |

## What it will not do

- **Guess.** Visa, pay, notice and relocation come from your saved answers only. "Have you ...?" is answered only if your CV shows it.
- **Answer personal questions or tick declarations.** Gender, ethnicity, health and promises such as "everything is true" are always yours. Pronouns too, unless you save yours in the settings. Privacy notices too, unless you switch on *Always agree to privacy notices* in the settings.
- **Write for employers who don't want AI texts.** If the form asks for your own words, it says so and writes nothing.

## Privacy

- Your details go from your JobMaster to the form in front of you, and nowhere else. The AI gets the questions, your CV facts and saved answers, without your email, phone and links.
- Some portals save a draft or upload the CV while the form is being filled in, just as when you type it yourself.
- It can read the three portals, your own JobMaster after you allow it, and a page on which you click the icon. No other site.
- It uses the browser's login to your JobMaster and stores no password.

## Files

`content.js` reads and fills in forms · `panel.*` side panel · `setup.*` settings page · `background.js` links tabs to jobs and notices sent applications · `dashboard.js` runs on your JobMaster page · `api.js` talks to JobMaster. The answers are made and checked in [`autofill.py`](../autofill.py).

## Releases

Raise `version` in `manifest.json` with every change; the pull request check insists on it. After the merge, GitHub Actions publishes the zip as a release and deploys the dashboard, which offers the same zip.
