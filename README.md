# Route Check

A phone web app that checks road and weather conditions for each leg of a
day's drive, at the time you'll actually be on that stretch.

- `index.html`: the app (for now, a status page showing road data age)
- `tools/fetch_roads.py`: downloads and trims NDDOT road files into
  `data/roads-now.json`
- `.github/workflows/roads.yml`: runs that every 15 minutes, 5 a.m.-10 p.m.
  Central, and publishes the site to GitHub Pages

Road data is provided as-is by the North Dakota DOT, without warranty or
liability. The app never downloads NDDOT files itself; only the scheduled job
does, at most once per 5 minutes. Weather from the National Weather Service.
