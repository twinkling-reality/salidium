# Salidium site

This app is the public landing page for Salidium. It explains the product, links to the CLI and documentation, and shares the same brand and theme behavior as the local review UI.

## Requirements

- Node.js `>=22.13.0`
- npm

## Local development

```bash
npm ci
npm run dev
```

The development server uses the Cloudflare-compatible vinext runtime. Site content and metadata live under `app/`; static files live under `public/`.

## Checks

```bash
npm run lint
npm test
```

`npm test` builds the deployable worker and verifies the rendered page. The root GitHub Actions workflow runs both checks on every change.

`node --test tests/frame.test.mjs` opens that build in a real browser and checks that the landing page and the docs share the same header and outer edges from 390 to 1920 pixels wide. It uses the Playwright installed at the repository root, so `npm test` does not run it.

## Hosting

`.openai/hosting.json` identifies the existing OpenAI Sites project. Hosting, publishing, and access-policy changes are managed separately from this repository workflow.
