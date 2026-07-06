const axios = require('axios');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');

const DO_API_URL = 'https://api.digitalocean.com/v2';
const DO_API_TOKEN = process.env.DO_API_TOKEN;
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const NAME_PREFIX = process.env.NAME_PREFIX || 'di-grabber';

function parseRegions(regionStr) {
  if (!regionStr || typeof regionStr !== 'string') return [];
  return regionStr.split(',').map((region) => region.trim()).filter(Boolean);
}

function parseBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).toLowerCase().trim();
  return ['1', 'true', 'yes', 'y'].includes(normalized);
}

const argv = yargs(hideBin(process.argv))
  .option('region', {
    type: 'string',
    description: 'Dedicated Inference region(s) — comma-separated for failover (e.g., tor1,nyc2,atl1)'
  })
  .option('model_slug', {
    type: 'string',
    description: 'Model slug to deploy (e.g., mistral/mistral-7b-instruct-v3)'
  })
  .option('accelerator_slug', {
    type: 'string',
    description: 'Accelerator/GPU slug (e.g., gpu-mi300x1-192gb)'
  })
  .option('vpc_uuid', {
    type: 'string',
    description: 'VPC UUID where the Dedicated Inference deployment should be provisioned'
  })
  .option('desired_count', {
    type: 'number',
    description: 'Desired number of deployments to maintain globally across all regions'
  })
  .option('accelerator_scale', {
    type: 'number',
    default: Number(process.env.ACCELERATOR_SCALE || 1),
    description: 'Number of accelerator instances per model deployment'
  })
  .option('accelerator_type', {
    type: 'string',
    default: process.env.ACCELERATOR_TYPE || 'prefill_decode',
    description: 'Accelerator type (default: prefill_decode)'
  })
  .option('enable_public_endpoint', {
    type: 'boolean',
    default: parseBoolean(process.env.ENABLE_PUBLIC_ENDPOINT, true),
    description: 'Whether to enable a public endpoint for the deployment'
  })
  .option('hugging_face_token', {
    type: 'string',
    default: process.env.HUGGING_FACE_TOKEN || '',
    description: 'Optional Hugging Face token for gated models'
  })
  .option('check_interval_seconds', {
    type: 'number',
    default: Number(process.env.CHECK_INTERVAL_SECONDS || 30),
    description: 'How often to poll for availability and create deployments'
  })
  .option('webhook_url', {
    type: 'string',
    description: 'Webhook URL for notifications (optional)'
  })
  .option('name_prefix', {
    type: 'string',
    default: NAME_PREFIX,
    description: 'Prefix used for created deployment names'
  })
  .demandOption(['model_slug', 'accelerator_slug', 'vpc_uuid', 'desired_count'], 'Please provide all required options')
  .check((parsedArgv) => {
    const regionsStr = parsedArgv.region || process.env.REGION;
    const regions = parseRegions(regionsStr);
    if (regions.length === 0) {
      throw new Error('At least one region is required. Use --region tor1,nyc2 or set REGION=tor1,nyc2');
    }
    if (!Number.isInteger(parsedArgv.desired_count) || parsedArgv.desired_count < 1) {
      throw new Error('--desired_count must be an integer >= 1');
    }
    if (!Number.isInteger(parsedArgv.accelerator_scale) || parsedArgv.accelerator_scale < 1) {
      throw new Error('--accelerator_scale must be an integer >= 1');
    }
    if (!Number.isInteger(parsedArgv.check_interval_seconds) || parsedArgv.check_interval_seconds < 5) {
      throw new Error('--check_interval_seconds must be an integer >= 5');
    }
    return true;
  })
  .help()
  .argv;

const regions = parseRegions(argv.region || process.env.REGION);
const webhookUrl = argv.webhook_url || WEBHOOK_URL;

const doClient = axios.create({
  baseURL: DO_API_URL,
  headers: {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + DO_API_TOKEN
  }
});

function isSlackWebhookUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'hooks.slack.com';
  } catch (_) {
    return false;
  }
}

async function notifyWebhook(data) {
  if (!webhookUrl) {
    return false;
  }

  let payload = data;
  if (typeof data === 'object' && data !== null && isSlackWebhookUrl(webhookUrl)) {
    if (data.event === 'dedicated_inference_created' && data.dedicated_inference) {
      payload = {
        text: `Dedicated Inference created: ${data.dedicated_inference.spec?.name || 'unknown'} (${data.dedicated_inference.id || 'pending-id'}) in ${data.configuration?.region || 'unknown region'} using ${data.configuration?.accelerator_slug || 'unknown accelerator'}.`
      };
    } else if (data.event === 'dedicated_inferences_created_summary') {
      payload = {
        text: `Created ${data.createdCount} Dedicated Inference deployment(s) (existing: ${data.existingCount}) for model ${data.configuration?.model_slug || 'unknown'} across regions: ${data.configuration?.regions || 'unknown'}.`
      };
    } else {
      payload = { text: `DI grabber notification: ${JSON.stringify(data)}` };
    }
  }

  try {
    console.log(`Sending webhook notification to ${webhookUrl}`);
    await axios.post(webhookUrl, payload);
    console.log('Webhook notification sent successfully');
    return true;
  } catch (error) {
    if (error.response) {
      console.error(
        'Error sending webhook notification:',
        `status=${error.response.status}`,
        'body=',
        JSON.stringify(error.response.data)
      );
    } else {
      console.error('Error sending webhook notification:', error.message);
    }
    return false;
  }
}

async function listDedicatedInferencesByRegion(region) {
  const allDeployments = [];
  let page = 1;
  let hasMorePages = true;

  while (hasMorePages) {
    try {
      const response = await doClient.get('/dedicated-inferences', {
        params: {
          region,
          page,
          per_page: 200
        }
      });

      const deployments = response.data.dedicated_inferences || [];
      const hasNextPage = Boolean(response.data?.links?.pages?.next);
      allDeployments.push(...deployments);
      hasMorePages = hasNextPage;
      page += 1;
    } catch (error) {
      console.error(`Error listing dedicated inferences in ${region}:`, error.response?.data || error.message);
      return allDeployments;
    }
  }

  return allDeployments;
}

function isManagedDeployment(deployment, namePrefix, modelSlug, acceleratorSlug) {
  const deploymentName = deployment?.spec?.name || '';
  if (!deploymentName.startsWith(`${namePrefix}-`)) {
    return false;
  }

  const modelDeployments = deployment?.spec?.model_deployments || [];
  return modelDeployments.some((modelDeployment) => {
    const hasModel = modelDeployment.model_slug === modelSlug;
    const accelerators = modelDeployment.accelerators || [];
    const hasAccelerator = accelerators.some((acc) => acc.accelerator_slug === acceleratorSlug);
    return hasModel && hasAccelerator;
  });
}

async function countManagedDeployments(config) {
  const { namePrefix, modelSlug, acceleratorSlug, regionsList } = config;
  const allManaged = [];

  for (const region of regionsList) {
    const deployments = await listDedicatedInferencesByRegion(region);
    const managed = deployments.filter((deployment) =>
      isManagedDeployment(deployment, namePrefix, modelSlug, acceleratorSlug)
    );
    allManaged.push(...managed);
  }

  return allManaged;
}

async function getSizeAvailability() {
  try {
    const response = await doClient.get('/dedicated-inferences/sizes');
    return {
      enabledRegions: response.data.enabled_regions || [],
      sizes: response.data.sizes || []
    };
  } catch (error) {
    console.error('Error fetching dedicated inference sizes:', error.response?.data || error.message);
    return null;
  }
}

function regionHasRequestedCapacity(availability, region, acceleratorSlug) {
  if (!availability) return true;

  const regionEnabled = availability.enabledRegions.includes(region);
  if (!regionEnabled) return false;

  return availability.sizes.some((size) => size.region === region && size.gpu_slug === acceleratorSlug);
}

async function createDedicatedInference(options) {
  const {
    deploymentName,
    region,
    modelSlug,
    acceleratorSlug,
    acceleratorScale,
    acceleratorType,
    vpcUuid,
    enablePublicEndpoint,
    huggingFaceToken
  } = options;

  const requestBody = {
    spec: {
      version: 1,
      name: deploymentName,
      region,
      vpc: {
        uuid: vpcUuid
      },
      enable_public_endpoint: enablePublicEndpoint,
      model_deployments: [
        {
          model_slug: modelSlug,
          model_provider: 'hugging_face',
          workload_config: {},
          accelerators: [
            {
              scale: acceleratorScale,
              type: acceleratorType,
              accelerator_slug: acceleratorSlug
            }
          ]
        }
      ]
    }
  };

  if (huggingFaceToken) {
    requestBody.access_tokens = {
      hugging_face_token: huggingFaceToken
    };
  }

  try {
    const response = await doClient.post('/dedicated-inferences', requestBody);
    return response.data.dedicated_inference || null;
  } catch (error) {
    console.error('Error creating dedicated inference:', error.response?.data || error.message);
    return null;
  }
}

async function checkAndCreateDedicatedInferences() {
  const config = {
    desiredCount: argv.desired_count,
    regionsList: regions,
    modelSlug: argv.model_slug,
    acceleratorSlug: argv.accelerator_slug,
    acceleratorScale: argv.accelerator_scale,
    acceleratorType: argv.accelerator_type,
    vpcUuid: argv.vpc_uuid,
    enablePublicEndpoint: argv.enable_public_endpoint,
    huggingFaceToken: argv.hugging_face_token,
    namePrefix: argv.name_prefix
  };

  console.log(`Checking for managed Dedicated Inference deployments across regions: ${config.regionsList.join(', ')}...`);

  const existingManaged = await countManagedDeployments(config);
  const existingCount = existingManaged.length;
  console.log(`Found ${existingCount} existing managed deployment(s). Desired count: ${config.desiredCount}`);

  const toCreate = Math.max(0, config.desiredCount - existingCount);
  if (toCreate === 0) {
    console.log(`No new deployments needed. Current count: ${existingCount}, desired: ${config.desiredCount}`);
    return;
  }

  const availability = await getSizeAvailability();
  if (availability) {
    console.log(`Available regions currently reporting capacity: ${availability.enabledRegions.join(', ') || 'none'}`);
  }

  let remaining = toCreate;
  const created = [];

  const existingByRegion = {};
  for (const deployment of existingManaged) {
    const deploymentRegion = deployment.region;
    if (deploymentRegion) {
      existingByRegion[deploymentRegion] = (existingByRegion[deploymentRegion] || 0) + 1;
    }
  }

  console.log(`Need to create ${toCreate} deployment(s). Trying regions in order: ${config.regionsList.join(', ')}...`);

  for (const region of config.regionsList) {
    if (remaining <= 0) break;

    if (!regionHasRequestedCapacity(availability, region, config.acceleratorSlug)) {
      console.log(`Skipping ${region}: requested accelerator ${config.acceleratorSlug} not currently available by sizes API.`);
      continue;
    }

    const baseIndex = existingByRegion[region] || 0;
    let createdInRegion = 0;

    while (remaining > 0) {
      const deploymentName = `${config.namePrefix}-${region}-${baseIndex + createdInRegion + 1}`;
      console.log(`Attempting to create deployment "${deploymentName}" in ${region}...`);

      const createdDeployment = await createDedicatedInference({
        deploymentName,
        region,
        modelSlug: config.modelSlug,
        acceleratorSlug: config.acceleratorSlug,
        acceleratorScale: config.acceleratorScale,
        acceleratorType: config.acceleratorType,
        vpcUuid: config.vpcUuid,
        enablePublicEndpoint: config.enablePublicEndpoint,
        huggingFaceToken: config.huggingFaceToken
      });

      if (!createdDeployment) {
        console.log(`Creation failed in ${region}. Trying next region...`);
        break;
      }

      created.push(createdDeployment);
      createdInRegion += 1;
      remaining -= 1;
      console.log(
        `Accepted deployment creation: ${deploymentName} (ID: ${createdDeployment.id || 'pending'}) in ${region} with status ${createdDeployment.status || 'unknown'}`
      );

      if (webhookUrl) {
        await notifyWebhook({
          event: 'dedicated_inference_created',
          dedicated_inference: createdDeployment,
          timestamp: new Date().toISOString(),
          configuration: {
            region,
            model_slug: config.modelSlug,
            accelerator_slug: config.acceleratorSlug
          }
        });
      }
    }
  }

  if (created.length > 1 && webhookUrl) {
    await notifyWebhook({
      event: 'dedicated_inferences_created_summary',
      createdCount: created.length,
      existingCount,
      deploymentIds: created.map((deployment) => deployment.id).filter(Boolean),
      timestamp: new Date().toISOString(),
      configuration: {
        regions: config.regionsList.join(','),
        model_slug: config.modelSlug,
        accelerator_slug: config.acceleratorSlug
      }
    });
  }

  if (created.length > 0) {
    console.log(`Successfully submitted ${created.length} new deployment(s).`);
  }
  if (remaining > 0) {
    console.log(`Warning: Could not submit ${remaining} deployment(s). All listed regions were exhausted this cycle.`);
  }
}

async function main() {
  if (!DO_API_TOKEN) {
    console.error('DO_API_TOKEN environment variable is not set');
    process.exit(1);
  }

  if (regions.length === 0) {
    console.error('At least one region is required. Set REGION or pass --region.');
    process.exit(1);
  }

  console.log('DigitalOcean Dedicated Inference Grabber started');
  console.log(
    `Configuration: model_slug=${argv.model_slug}, accelerator_slug=${argv.accelerator_slug}, regions=${regions.join(',')}, desired_count=${argv.desired_count}, deployment_name=${argv.name_prefix}-{region}-{index}`
  );

  if (webhookUrl) {
    console.log(`Webhook notifications enabled: ${webhookUrl}`);
  } else {
    console.log('Webhook notifications disabled. Set WEBHOOK_URL or --webhook_url to enable.');
  }

  await checkAndCreateDedicatedInferences();

  const intervalMs = argv.check_interval_seconds * 1000;
  setInterval(checkAndCreateDedicatedInferences, intervalMs);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
