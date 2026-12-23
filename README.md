# AssetScore

Public preview of [AssetScore.net](https://assetscore.net). Score any investment in seconds.

## Develop

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Ranking publication

Scheduled ranking publication is temporarily suspended. The nightly `publish-rankings.yml`
schedule only runs a gate job that logs the suspension and exits before checkout, secrets,
publication, commit or push.

To publish manually, run the **Nightly rankings** workflow from the Actions tab and enter
`PUBLISH RANKINGS` exactly in `confirm_publication`. Any other value exits before any write.
`scripts/publish-top-rated.ts` enforces the same rule: it refuses scheduled runs and any run
where `ASSETSCORE_RANKING_PUBLISH_CONFIRM` is not exactly `PUBLISH RANKINGS`.

Resuming scheduled publication requires a reviewed commit that changes both the gate job in
`.github/workflows/publish-rankings.yml` and `scripts/ranking-publication-gate.ts`, and
updates `src/lib/ranking-publication-gate.test.ts`.

## Stack

Next.js 15, React 19, TypeScript, Tailwind CSS 4, App Router.
