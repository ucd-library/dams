# reprocess-images

Reprocess the `image-products` workflow for every image in a collection. Uses the `fin` cli, which must already be configured with host and auth.

## Setup

```bash
npm install
```

## Usage

```bash
node index.js <collection-ark> [options]
```

Options:

- `-l, --limit <n>` max number of workflows to start (0 = no limit, default)
- `-d, --delay <ms>` milliseconds to wait after each workflow start (default 0)
- `-w, --skip-window <hours>` skip images with an `image-products` workflow created within this many hours (default 24, 0 = never skip)
- `-f, --rerun-failed` restart images whose workflow within the skip window failed
- `--dry-run` log actions without starting workflows

Examples:

```bash
# see what would happen for the first 5 images
node index.js ark:/87293/d3xp6vb8p --limit 5 --dry-run

# start 10, wait 1s between each
node index.js ark:/87293/d3xp6vb8p --limit 10 --delay 1000

# run everything, restarting failed runs from the last 12 hours
node index.js ark:/87293/d3xp6vb8p --skip-window 12 --rerun-failed
```

Each image is logged with its action: `started`, `restarted (previous failed ...)`, `already started within Nh (...)`, `skipped (not image)` or `error: ...`. A summary is printed at the end.
