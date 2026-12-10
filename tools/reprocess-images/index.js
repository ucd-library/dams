#! /usr/bin/env node
import { execFile } from 'child_process';
import { promisify } from 'util';
import { Command } from 'commander';

const execFileAsync = promisify(execFile);

const WORKFLOW_NAME = 'image-products';
const IMAGE_EXTENSIONS = ['tif', 'tiff', 'jpg', 'jpeg', 'png', 'jp2', 'gif', 'webp', 'bmp'];
const FAILED_STATES = ['failed', 'error'];
const HAS_PART = 'http://schema.org/hasPart';
const ASSOCIATED_MEDIA = 'http://schema.org/associatedMedia';

/**
 * @function fin
 * @description run a fin cli command (no shell) and return stdout
 *
 * @param {Array<String>} args fin cli arguments
 *
 * @returns {Promise<String>} stdout of the command
 */
async function fin(args) {
  try {
    let { stdout } = await execFileAsync('fin', args, { maxBuffer: 1024 * 1024 * 100 });
    return stdout;
  } catch(e) {
    let msg = (e.stderr || e.stdout || e.message || '').toString().trim();
    throw new Error(`fin ${args.join(' ')} failed: ${msg}`);
  }
}

/**
 * @function finJson
 * @description run a fin cli command and parse stdout as JSON
 *
 * @param {Array<String>} args fin cli arguments
 *
 * @returns {Promise<any>} parsed JSON response
 */
async function finJson(args) {
  let stdout = await fin(args);
  try {
    return JSON.parse(stdout);
  } catch(e) {
    throw new Error(`Unable to parse JSON from fin ${args.join(' ')}: ${stdout.substring(0, 200)}`);
  }
}

/**
 * @function getJsonLd
 * @description fetch a fin path as JSON-LD
 *
 * @param {String} path fin path, ex: /item/ark:/87293/d3rr1ps6q
 *
 * @returns {Promise<Array<Object>>} JSON-LD graph array
 */
async function getJsonLd(path) {
  let resp = await finJson(['http', 'get', '-P', 'b', '-H', 'accept: application/ld+json', '--', path]);
  if( !Array.isArray(resp) ) resp = [resp];
  return resp;
}

/**
 * @function toFinPath
 * @description convert a full fcrepo url to a fin path starting at the given root
 * ex: https://host/fcrepo/rest/item/ark:/87293/foo -> /item/ark:/87293/foo
 *
 * @param {String} id fcrepo @id url
 * @param {Object} opts
 * @param {String} opts.root root path segment, ex: /item/
 *
 * @returns {String|null} fin path or null if root not found
 */
function toFinPath(id, opts={}) {
  let root = opts.root || '/item/';
  let index = id.indexOf(root);
  if( index === -1 ) return null;
  return id.substring(index);
}

/**
 * @function findNode
 * @description find the JSON-LD node whose @id ends with the given path
 *
 * @param {Array<Object>} graph JSON-LD graph array
 * @param {String} path fin path
 *
 * @returns {Object|undefined} matching node
 */
function findNode(graph, path) {
  return graph.find(node => node['@id'] && node['@id'].endsWith(path)) || graph[0];
}

/**
 * @function getCollectionItems
 * @description get all item fin paths for a collection
 *
 * @param {String} ark collection ark, ex: ark:/87293/d3xp6vb8p
 *
 * @returns {Promise<Array<String>>} item fin paths, ex: /item/ark:/87293/d3rr1ps6q
 */
async function getCollectionItems(ark) {
  let path = `/collection/${ark}`;
  let graph = await getJsonLd(path);
  let node = findNode(graph, path);
  if( !node ) throw new Error(`Collection not found: ${path}`);

  return (node[HAS_PART] || [])
    .map(part => toFinPath(part['@id'] || '', { root: '/item/' }))
    .filter(p => p);
}

/**
 * @function isImage
 * @description check if a path has an image file extension
 *
 * @param {String} path file path
 *
 * @returns {Boolean}
 */
function isImage(path) {
  let ext = path.split('.').pop().toLowerCase();
  return IMAGE_EXTENSIONS.includes(ext);
}

/**
 * @function getItemMedia
 * @description get all associatedMedia fin paths for an item
 *
 * @param {String} itemPath item fin path, ex: /item/ark:/87293/d3rr1ps6q
 *
 * @returns {Promise<Array<String>>} media fin paths
 */
async function getItemMedia(itemPath) {
  let graph = await getJsonLd(itemPath);
  let node = findNode(graph, itemPath);
  if( !node ) throw new Error(`Item not found: ${itemPath}`);

  return (node[ASSOCIATED_MEDIA] || [])
    .map(media => toFinPath(media['@id'] || '', { root: '/item/' }))
    .filter(p => p);
}

/**
 * @function getRecentImageWorkflow
 * @description get the most recent image-products workflow created within the skip window
 *
 * @param {String} imagePath image fin path
 * @param {Object} opts
 * @param {Number} opts.skipWindow window in hours
 *
 * @returns {Promise<Object|null>} most recent workflow or null
 */
async function getRecentImageWorkflow(imagePath, opts={}) {
  let workflows = await finJson(['workflow', 'get', imagePath, '-P', 'b']);
  if( !Array.isArray(workflows) ) workflows = workflows ? [workflows] : [];

  let cutoff = Date.now() - (opts.skipWindow * 60 * 60 * 1000);

  let recent = workflows
    .filter(w => w.name === WORKFLOW_NAME)
    .filter(w => new Date(w.created).getTime() >= cutoff)
    .sort((a, b) => new Date(b.created).getTime() - new Date(a.created).getTime());

  return recent[0] || null;
}

/**
 * @function startImageWorkflow
 * @description start (force) an image-products workflow for an image
 *
 * @param {String} imagePath image fin path
 *
 * @returns {Promise<String>} fin cli output
 */
async function startImageWorkflow(imagePath) {
  return fin(['workflow', 'start', imagePath, WORKFLOW_NAME, '--force']);
}

/**
 * @function sleep
 * @description wait for given number of milliseconds
 *
 * @param {Number} ms milliseconds
 *
 * @returns {Promise}
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * @function processImage
 * @description check workflow state for an image and start a workflow if needed
 *
 * @param {String} imagePath image fin path
 * @param {Object} opts command options
 * @param {Number} opts.skipWindow skip window in hours
 * @param {Boolean} opts.dryRun do not start workflows
 * @param {Boolean} opts.rerunFailed restart failed workflows within skip window
 *
 * @returns {Promise<Object>} result with status (started|restarted|skipped-recent) and message
 */
async function processImage(imagePath, opts={}) {
  let recent = null;
  if( opts.skipWindow > 0 ) {
    recent = await getRecentImageWorkflow(imagePath, opts);
  }

  let status = 'started';
  let message = opts.dryRun ? 'would start' : 'started';

  if( recent ) {
    let failed = FAILED_STATES.includes(recent.state);
    if( failed && opts.rerunFailed ) {
      status = 'restarted';
      message = `${opts.dryRun ? 'would restart' : 'restarted'} (previous ${recent.state} ${recent.created})`;
    } else {
      return {
        status: 'skipped-recent',
        message: `already started within ${opts.skipWindow}h (state: ${recent.state}, created: ${recent.created})`
      };
    }
  }

  if( !opts.dryRun ) {
    await startImageWorkflow(imagePath);
  }

  return { status, message };
}

/**
 * @function run
 * @description reprocess all images in a collection
 *
 * @param {String} ark collection ark
 * @param {Object} opts command options
 * @param {Number} opts.limit max number of workflows to start
 * @param {Number} opts.delay ms to wait after each start
 * @param {Number} opts.skipWindow skip window in hours
 * @param {Boolean} opts.dryRun do not start workflows
 * @param {Boolean} opts.rerunFailed restart failed workflows within skip window
 *
 * @returns {Promise}
 */
async function run(ark, opts={}) {
  let summary = { started: 0, restarted: 0, 'skipped-recent': 0, 'skipped-not-image': 0, errors: 0 };
  let startCount = 0;

  console.log(`Fetching items for collection ${ark}`);
  let items = await getCollectionItems(ark);
  console.log(`Found ${items.length} items${opts.dryRun ? ' (dry run)' : ''}`);

  let limitReached = false;
  for( let i = 0; i < items.length; i++ ) {
    let itemPath = items[i];
    let prefix = `[${i+1}/${items.length}]`;

    let media;
    try {
      media = await getItemMedia(itemPath);
    } catch(e) {
      summary.errors++;
      console.log(`${prefix} ${itemPath} - error: ${e.message}`);
      continue;
    }

    if( media.length === 0 ) {
      console.log(`${prefix} ${itemPath} - no associated media`);
      continue;
    }

    for( let imagePath of media ) {
      if( !isImage(imagePath) ) {
        summary['skipped-not-image']++;
        console.log(`${prefix} ${imagePath} - skipped (not image)`);
        continue;
      }

      try {
        let result = await processImage(imagePath, opts);
        summary[result.status]++;
        console.log(`${prefix} ${imagePath} - ${result.message}`);

        if( result.status === 'started' || result.status === 'restarted' ) {
          startCount++;
          if( opts.delay > 0 && !opts.dryRun ) await sleep(opts.delay);
        }
      } catch(e) {
        summary.errors++;
        console.log(`${prefix} ${imagePath} - error: ${e.message}`);
      }

      if( opts.limit && startCount >= opts.limit ) {
        limitReached = true;
        break;
      }
    }

    if( limitReached ) {
      console.log(`Limit of ${opts.limit} reached`);
      break;
    }
  }

  let verb = opts.dryRun ? 'would start' : 'started';
  console.log('\nSummary:');
  console.log(`  ${verb}: ${summary.started}`);
  console.log(`  ${opts.dryRun ? 'would restart' : 'restarted'} (failed): ${summary.restarted}`);
  console.log(`  already started within ${opts.skipWindow}h: ${summary['skipped-recent']}`);
  console.log(`  skipped (not image): ${summary['skipped-not-image']}`);
  console.log(`  errors: ${summary.errors}`);
}

/**
 * @function parseNumber
 * @description commander option parser for non-negative numbers
 *
 * @param {String} value raw option value
 *
 * @returns {Number}
 */
function parseNumber(value) {
  let n = Number(value);
  if( isNaN(n) || n < 0 ) throw new Error(`Invalid number: ${value}`);
  return n;
}

const program = new Command();
program
  .name('reprocess-images')
  .description('Reprocess image-products workflows for all images in a collection. Uses the fin cli (must already be configured with host and auth).')
  .argument('<collection-ark>', 'collection ark, ex: ark:/87293/d3xp6vb8p')
  .option('-l, --limit <n>', 'max number of workflows to start (0 = no limit)', parseNumber, 0)
  .option('-d, --delay <ms>', 'milliseconds to wait after each workflow start', parseNumber, 0)
  .option('-w, --skip-window <hours>', 'skip images with an image-products workflow created within this many hours (0 = never skip)', parseNumber, 24)
  .option('-f, --rerun-failed', 'restart images whose workflow within the skip window failed', false)
  .option('--dry-run', 'log actions without starting workflows', false)
  .action(async (ark, opts) => {
    try {
      await run(ark, opts);
    } catch(e) {
      console.error(e.message);
      process.exit(1);
    }
  });

program.parse(process.argv);
