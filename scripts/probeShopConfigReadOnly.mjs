/**
 * READ-ONLY production probe for Workstream 1 shop configuration.
 *
 * Purpose
 * -------
 * Reports aggregate/anonymized facts about the six shop fields affected by
 * Workstream 1. It never prints shop names, contact details, document IDs,
 * complete documents, credentials, or connection URIs.
 *
 * Safety
 * ------
 * - Read-only: only MongoClient.connect() plus a single aggregate() query.
 * - Does not load `.env`.
 * - Uses the approved secret-management injection point via the environment
 *   variable SHOP_CONFIG_PROBE_MONGO_URI (never a CLI argument or file).
 * - Requires --confirm-read-only after the probe has been reviewed.
 * - Refuses loopback targets unless --allow-loopback is passed, and labels such
 *   a run as non-production so it cannot be mistaken for production evidence.
 * - No writes, migrations, indexes, updates, saves, deletes, or schema repair.
 *
 * Example (after review and with credentials injected securely):
 *   SHOP_CONFIG_PROBE_MONGO_URI="<secret-managed uri>" \
 *     node scripts/probeShopConfigReadOnly.mjs --confirm-read-only
 */
import mongoose from 'mongoose';

const CONFIG_FIELDS = [
  { name: 'purchasingEnabled', kind: 'boolean', defaultValue: true },
  { name: 'shiftManagementEnabled', kind: 'boolean', defaultValue: false },
  { name: 'showStaffCommission', kind: 'boolean', defaultValue: false },
  {
    name: 'purchaseCostAllocationMethod',
    kind: 'enum',
    defaultValue: 'none',
    allowed: ['none', 'quantity', 'value'],
  },
];

const LOCATION_FIELDS = ['county', 'subCounty'];

const printHelp = () => {
  console.log(`Read-only shop configuration probe.

Required environment:
  SHOP_CONFIG_PROBE_MONGO_URI   Production MongoDB URI injected by the approved
                                secret-management mechanism. Do not place the URI
                                in CLI arguments, source files, or reports.

Required flag:
  --confirm-read-only           Confirms the probe has been reviewed and approved
                                for read-only execution.

Optional:
  --allow-loopback              Permit a loopback target for local validation only.
                                Output is labelled non-production.

This script performs no writes and prints only anonymized aggregate counts.
`);
};

const parseUriClassification = (uri) => {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.replace(':', '');
  if (scheme !== 'mongodb' && scheme !== 'mongodb+srv') return null;
  const host = parsed.hostname;
  const hostClass = /^(localhost|127\.0\.0\.1|::1)$/i.test(host)
    ? 'loopback'
    : /\.mongodb\.net$/i.test(host) ? 'atlas' : 'remote-host';
  return {
    scheme,
    hostClass,
    database: (parsed.pathname || '/').replace(/^\//, '') || '(default)',
  };
};

const valueLabelExpression = (fieldPath) => ({
  $let: {
    vars: { fieldType: { $type: fieldPath } },
    in: {
      type: '$$fieldType',
      value: {
        $switch: {
          branches: [
            { case: { $eq: ['$$fieldType', 'bool'] }, then: fieldPath },
            { case: { $eq: ['$$fieldType', 'string'] }, then: { $substrCP: [fieldPath, 0, 64] } },
            {
              case: { $in: ['$$fieldType', ['int', 'long', 'double', 'decimal']] },
              then: { $toString: fieldPath },
            },
            { case: { $eq: ['$$fieldType', 'null'] }, then: 'null' },
          ],
          default: { $concat: ['<', '$$fieldType', '>'] },
        },
      },
    },
  },
});

const buildFacet = () => {
  const facet = {
    total: [{ $count: 'count' }],
  };

  for (const { name } of CONFIG_FIELDS) {
    facet[`${name}Types`] = [
      { $group: { _id: { $type: `$${name}` }, count: { $sum: 1 } } },
      { $project: { _id: 0, type: '$_id', count: 1 } },
      { $sort: { type: 1 } },
    ];
    facet[`${name}Values`] = [
      { $group: { _id: valueLabelExpression(`$${name}`), count: { $sum: 1 } } },
      { $project: { _id: 0, type: '$_id.type', value: '$_id.value', count: 1 } },
      { $sort: { count: -1, type: 1, value: 1 } },
    ];
  }

  for (const name of LOCATION_FIELDS) {
    facet[`${name}Types`] = [
      { $group: { _id: { $type: `$${name}` }, count: { $sum: 1 } } },
      { $project: { _id: 0, type: '$_id', count: 1 } },
      { $sort: { type: 1 } },
    ];
  }

  return facet;
};

const countForType = (presence, type) => (
  presence.find((row) => row.type === type)?.count ?? 0
);

const summarizeConfigField = (field, presence, distinctValues) => {
  const missing = countForType(presence, 'missing');
  const total = presence.reduce((sum, row) => sum + row.count, 0);
  const present = total - missing;

  let validCount = 0;
  let invalidTypeCount = 0;
  let invalidValueCount = 0;
  const validValues = [];
  const invalidValues = [];

  for (const row of distinctValues) {
    if (row.type === 'missing') continue;
    if (field.kind === 'boolean') {
      if (row.type === 'bool') {
        validCount += row.count;
        validValues.push(row);
      } else {
        invalidTypeCount += row.count;
        invalidValues.push(row);
      }
      continue;
    }

    if (row.type !== 'string') {
      invalidTypeCount += row.count;
      invalidValues.push({ ...row, reason: 'invalid_type' });
    } else if (field.allowed.includes(row.value)) {
      validCount += row.count;
      validValues.push(row);
    } else {
      invalidValueCount += row.count;
      invalidValues.push({ ...row, reason: 'invalid_value' });
    }
  }

  const differingFromDefault = validValues.filter((row) => row.value !== field.defaultValue);

  return {
    total,
    present,
    missing,
    validCount,
    invalidTypeCount,
    invalidValueCount,
    presence: Object.fromEntries(presence.map((row) => [row.type, row.count])),
    distinctValues,
    validValuesDifferingFromDefault: differingFromDefault,
    invalidValues,
  };
};

const summarizeLocationField = (presence, total) => {
  const missing = countForType(presence, 'missing');
  const stringCount = countForType(presence, 'string');
  return {
    total,
    present: total - missing,
    missing,
    stringCount,
    invalidTypeCount: total - missing - stringCount,
    presence: Object.fromEntries(presence.map((row) => [row.type, row.count])),
  };
};

const main = async () => {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
    return;
  }

  const uri = process.env.SHOP_CONFIG_PROBE_MONGO_URI;
  if (!uri) {
    console.error('Refusing to run: SHOP_CONFIG_PROBE_MONGO_URI is not set. No connection attempted.');
    console.error('Inject the production URI through the approved secret-management mechanism after review.');
    process.exitCode = 1;
    return;
  }

  if (!process.argv.includes('--confirm-read-only')) {
    console.error('Refusing to run: pass --confirm-read-only after the probe has been reviewed.');
    process.exitCode = 1;
    return;
  }

  const target = parseUriClassification(uri);
  if (!target) {
    console.error('Refusing to run: SHOP_CONFIG_PROBE_MONGO_URI is not a recognised MongoDB URI.');
    process.exitCode = 1;
    return;
  }

  const allowLoopback = process.argv.includes('--allow-loopback');
  if (target.hostClass === 'loopback' && !allowLoopback) {
    console.error('Refusing to run: loopback targets require --allow-loopback and are not production evidence.');
    process.exitCode = 1;
    return;
  }

  const { MongoClient } = mongoose.mongo;
  const client = new MongoClient(uri, {
    appName: 'duqana-shop-config-readonly-probe',
    readPreference: 'secondaryPreferred',
    serverSelectionTimeoutMS: 15000,
  });

  try {
    await client.connect();
    const collection = client.db().collection('shops');
    const [result] = await collection.aggregate(
      [{ $facet: buildFacet() }],
      { allowDiskUse: true },
    ).toArray();

    const totalShops = result.total[0]?.count ?? 0;
    const configurationFields = {};
    for (const field of CONFIG_FIELDS) {
      configurationFields[field.name] = summarizeConfigField(
        field,
        result[`${field.name}Types`] ?? [],
        result[`${field.name}Values`] ?? [],
      );
    }

    const locationFields = {};
    for (const name of LOCATION_FIELDS) {
      locationFields[name] = summarizeLocationField(result[`${name}Types`] ?? [], totalShops);
    }

    const invalidAllocationEnumValues = (configurationFields.purchaseCostAllocationMethod.invalidValues ?? [])
      .filter((row) => row.reason === 'invalid_value');

    const output = {
      probe: 'duqana-shop-config-readonly-v1',
      readOnly: true,
      productionEvidence: target.hostClass !== 'loopback',
      generatedAt: new Date().toISOString(),
      target,
      shopDocumentCount: totalShops,
      configurationFields,
      locationFields,
      summary: {
        missingByField: Object.fromEntries(
          CONFIG_FIELDS.map((field) => [field.name, configurationFields[field.name].missing]),
        ),
        validValuesDifferingFromDefaults: Object.fromEntries(
          CONFIG_FIELDS.map((field) => [
            field.name,
            configurationFields[field.name].validValuesDifferingFromDefault,
          ]),
        ),
        invalidAllocationEnumValues,
      },
    };

    console.log(JSON.stringify(output, null, 2));
  } finally {
    await client.close();
  }
};

main().catch((error) => {
  // Do not print URI, credentials, or raw documents on failure.
  console.error('Read-only shop configuration probe failed:', error?.name ?? 'Error');
  process.exitCode = 1;
});
