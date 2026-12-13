import * as fs from 'fs';
import * as path from 'path';
import { Construct } from 'constructs';
import {
  aws_athena as athena,
  aws_apigatewayv2 as apigateway,
  aws_apigatewayv2_authorizers as authorizers,
  aws_apigatewayv2_integrations as integrations,
  aws_certificatemanager as acm,
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins as origins,
  aws_events as events,
  aws_events_targets as eventTargets,
  aws_glue as glue,
  aws_cloudwatch as cloudwatch,
  aws_iam as iam,
  aws_kinesisfirehose as firehose,
  aws_lambda as lambda,
  aws_logs as logs,
  aws_route53 as route53,
  aws_route53_targets as targets,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  aws_s3_notifications as s3n,
  aws_ssm as ssm,
  CfnOutput,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  StackProps,
} from 'aws-cdk-lib';

const ROOT = path.join(__dirname, '..');
const API_ROUTES: string[] = JSON.parse(fs.readFileSync(path.join(ROOT, 'lambda/dashboard/api-routes.json'), 'utf8'));

// Drops whole-line comments and indentation to keep CloudFront Functions small (10 KB limit).
const squeeze = (code: string) => code.split('\n').filter((line) => !/^\s*\/\//.test(line))
  .map((line) => line.trim()).filter(Boolean).join('\n');

/** The page-events CloudFront Function with its sites filled in. */
export function pageEventsSource(sites: { key: string; host: string }[]): string {
  return squeeze(fs.readFileSync(path.join(ROOT, 'functions/page-events.js'), 'utf8'))
    .replace('var SITES = __SITES__', () => `var SITES = ${JSON.stringify(Object.fromEntries(sites.map((s) => [s.host, s.key])))}`);
}

/** The page script (/t/s.js), served from the dashboard bucket. It finds its endpoints from its own URL. */
export function pageScriptSource(): string {
  return squeeze(fs.readFileSync(path.join(ROOT, 'functions/page-script.js'), 'utf8'));
}

export const GLUE_DATABASE = 'traffic';
export const GLUE_TABLE = 'cloudfront_logs';
export const GLUE_ARCHIVE_TABLE = 'cloudfront_logs_archive';
export const ATHENA_WORKGROUP = 'traffic';
const HOSTING_KEY = 'hosting/asns.json';
export const GLUE_BOTS_TABLE = 'bot_ips';
export const GLUE_REPUTATION_TABLE = 'ip_reputation';
export const GLUE_CITIES_TABLE = 'ip_cities';
export const GLUE_EVENTS_TABLE = 'page_events';
// The collector's rich events (lambda/collector), JSON lines from Firehose under content/events/dt=YYYY-MM-DD/.
export const GLUE_CONTENT_TABLE = 'content_events';
export const CONTENT_PREFIX = 'content';
// Signed-in browsers (lambda/dashboard/signed.js): JSON lines under signed/dt=YYYY-MM-DD/.
export const GLUE_SIGNED_TABLE = 'signed_visitors';
export const SIGNED_PREFIX = 'signed';
// Other dliu.com apps' servers invoke this function directly (IAM) after a verified sign-in; the name is fixed so
// they can grant themselves lambda:InvokeFunction on it.
export const SIGNED_IN_FUNCTION_NAME = 'dliu-traffic-signed-in';
export const CONTENT_COLUMNS: Array<[string, string]> = [
  ['rt', 'string'], ['site', 'string'], ['ip', 'string'], ['country', 'string'], ['asn', 'string'], ['ua', 'string'],
  ['vid', 'string'], ['vidst', 'string'], ['evid', 'string'], ['evidst', 'string'], ['test', 'boolean'],
  ['pv', 'string'], ['e', 'string'], ['n', 'int'], ['ct', 'string'], ['cid', 'string'], ['sid', 'string'], ['d', 'string'],
];
// The signing key for dl_vid/dl_evid: a SecureString for the collector and the same value in the visitor
// function's KeyValueStore (scripts/set-visitor-key.sh writes both).
export const VISITOR_KEY_PARAMETER = '/traffic-monitor/visitor-key';
// Page script reports (functions/page-events.js) are delivered here by the dashboard distribution's logging.
export const EVENTS_PREFIX = 'events';
// The dashboard distribution's log fields: no query string (sign-in callbacks carry codes) and no cookies.
export const EVENT_FIELDS: Array<[string, string]> = [
  ['date', 'date'], ['time', 'time'], ['c_ip', 'c-ip'], ['cs_method', 'cs-method'], ['cs_uri_stem', 'cs-uri-stem'],
  ['sc_status', 'sc-status'], ['cs_user_agent', 'cs(User-Agent)'], ['c_country', 'c-country'], ['asn', 'asn'],
  ['log_data', 'viewer-request-log-data'],
];
export const PARAMETER_PREFIX = '/traffic-monitor';
// Shared by every dliu.com app; owned by the dliu-com/audit stack.
export const TENANT_PARAMETER = '/dliu/entra-tenant-id';
export const VISITOR_FUNCTION_NAME = 'dliu-visitor-id';
export const GEO_POLICY_NAME = 'dliu-traffic-geo';

// CloudFront standard (legacy) access log fields, in file order.
export const LOG_COLUMNS: Array<[string, string]> = [
  ['date', 'date'], ['time', 'string'], ['x_edge_location', 'string'], ['sc_bytes', 'bigint'],
  ['c_ip', 'string'], ['cs_method', 'string'], ['cs_host', 'string'], ['cs_uri_stem', 'string'],
  ['sc_status', 'int'], ['cs_referrer', 'string'], ['cs_user_agent', 'string'], ['cs_uri_query', 'string'],
  ['cs_cookie', 'string'], ['x_edge_result_type', 'string'], ['x_edge_request_id', 'string'], ['x_host_header', 'string'],
  ['cs_protocol', 'string'], ['cs_bytes', 'bigint'], ['time_taken', 'float'], ['x_forwarded_for', 'string'],
  ['ssl_protocol', 'string'], ['ssl_cipher', 'string'], ['x_edge_response_result_type', 'string'], ['cs_protocol_version', 'string'],
  ['fle_status', 'string'], ['fle_encrypted_fields', 'int'], ['c_port', 'int'], ['time_to_first_byte', 'float'],
  ['x_edge_detailed_result_type', 'string'], ['sc_content_type', 'string'], ['sc_content_len', 'bigint'],
  ['sc_range_start', 'bigint'], ['sc_range_end', 'bigint'],
];

// Extra standard logging (v2) fields, after the legacy ones: viewer country, viewer network (ASN) and
// the visitor ID the visitor-id function logs. Files from legacy logging read these as NULL.
export const ADDED_COLUMNS: Array<[string, string]> = [['c_country', 'string'], ['asn', 'string'], ['vid_log', 'string']];

// Standard logging (v2) is delivered under this prefix (see log-delivery-stack.ts).
export const V2_PREFIX = 'raw-v2';

export interface TrafficMonitorStackProps extends StackProps {
  /** Sites: key is the log prefix (raw/<key>/) and Athena partition; host is shown on the dashboard. */
  /** private: left out of the public figures guests see (signed-in use is unchanged). */
  /** catalog: the site publishes https://<host>/content-catalog.json (content titles; lambda/dashboard/catalog.js). */
  sites: { key: string; host: string; private?: boolean; catalog?: boolean }[];
  /** Subdomain for the dashboard, under the MainDomain export. */
  dashboardSubdomain?: string;
  /** Raw log retention. */
  retentionDays?: number;
}

export class TrafficMonitorStack extends Stack {
  readonly logBucket: s3.Bucket;
  /** The dashboard distribution, which also serves the page script and takes its reports. */
  readonly dashboardDistributionId: string;

  constructor(scope: Construct, id: string, props: TrafficMonitorStackProps) {
    super(scope, id, props);

    const subdomain = props.dashboardSubdomain ?? 'traffic';
    const rootDomain = Fn.importValue('MainDomain');
    const domainName = Fn.join('', [`${subdomain}.`, rootDomain]);
    const siteUrl = Fn.join('', ['https://', domainName]);
    const hostedZone = route53.HostedZone.fromHostedZoneAttributes(this, 'ImportedHostedZone', {
      zoneName: rootDomain,
      hostedZoneId: Fn.importValue('MainHostedZoneId'),
    });

    // ---------- Log storage ----------
    // CloudFront standard logging writes with ACLs, so ownership cannot be BucketOwnerEnforced.
    const logBucket = new s3.Bucket(this, 'LogBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_PREFERRED,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        { id: 'expire-logs', prefix: 'logs/', expiration: Duration.days(props.retentionDays ?? 365) },
        { id: 'expire-log-archive', prefix: 'archive/', expiration: Duration.days(props.retentionDays ?? 365) },
        { id: 'expire-unprocessed-raw', prefix: 'raw/', expiration: Duration.days(1) },
        { id: 'expire-unprocessed-raw-v2', prefix: `${V2_PREFIX}/`, expiration: Duration.days(1) },
        { id: 'expire-bot-verdicts', prefix: 'bots/dt=', expiration: Duration.days(props.retentionDays ?? 365) },
        { id: 'expire-abuseipdb-results', prefix: 'reputation/', expiration: Duration.days(180) },
        { id: 'expire-db-ip-cities', prefix: 'cities/dt=', expiration: Duration.days(props.retentionDays ?? 365) },
        { id: 'expire-page-events', prefix: `${EVENTS_PREFIX}/`, expiration: Duration.days(props.retentionDays ?? 365) },
        { id: 'expire-content-events', prefix: `${CONTENT_PREFIX}/`, expiration: Duration.days(props.retentionDays ?? 365) },
        // Kept twice as long as the events, so a sign-in still leaves out every event it can apply to (a browser's
        // events a year before and after it). Signing in again renews it.
        { id: 'expire-signed-in-marks', prefix: `${SIGNED_PREFIX}/`, expiration: Duration.days(2 * (props.retentionDays ?? 365)) },
        { id: 'expire-abuseipdb-runs', prefix: 'abuseipdb/runs/', expiration: Duration.days(120) },
        // The bot check's per-day counts are needed for 4 days (bots.js); bot-state/reputation.json is kept.
        { id: 'expire-bot-check-state', prefix: 'bot-state/dt=', expiration: Duration.days(7) },
        { id: 'abort-multipart', abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
    });
    this.logBucket = logBucket;

    // Standard logging (v2) writes through CloudWatch Logs vended delivery, created in us-east-1.
    logBucket.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'AWSLogDeliveryWrite',
      principals: [new iam.ServicePrincipal('delivery.logs.amazonaws.com')],
      actions: ['s3:PutObject'],
      resources: [logBucket.arnForObjects(`${V2_PREFIX}/*`), logBucket.arnForObjects(`${EVENTS_PREFIX}/*`)],
      conditions: {
        StringEquals: { 's3:x-amz-acl': 'bucket-owner-full-control', 'aws:SourceAccount': this.account },
        ArnLike: { 'aws:SourceArn': `arn:aws:logs:us-east-1:${this.account}:delivery-source:*` },
      },
    }));
    logBucket.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'AWSLogDeliveryAclCheck',
      principals: [new iam.ServicePrincipal('delivery.logs.amazonaws.com')],
      actions: ['s3:GetBucketAcl'],
      resources: [logBucket.bucketArn],
      conditions: {
        StringEquals: { 'aws:SourceAccount': this.account },
        ArnLike: { 'aws:SourceArn': `arn:aws:logs:us-east-1:${this.account}:delivery-source:*` },
      },
    }));

    const partitioner = new lambda.Function(this, 'LogPartitioner', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(ROOT, 'lambda/partitioner')),
      timeout: Duration.seconds(60),
      memorySize: 512,
      description: 'Files CloudFront logs from raw/ and raw-v2/ into logs/site=<site>/dt=<day>/',
      logGroup: new logs.LogGroup(this, 'LogPartitionerLogs', {
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    for (const prefix of ['raw', V2_PREFIX]) {
      logBucket.grantRead(partitioner, `${prefix}/*`);
      logBucket.grantDelete(partitioner, `${prefix}/*`);
      logBucket.addEventNotification(s3.EventType.OBJECT_CREATED, new s3n.LambdaDestination(partitioner), { prefix: `${prefix}/` });
    }
    logBucket.grantPut(partitioner, 'logs/*');

    // ---------- Visitor cookie (attached by each site at viewer-response) ----------
    // The key that signs new visitor IDs lives in this store (scripts/set-visitor-key.sh); until it is set the
    // function keeps issuing unsigned IDs.
    const visitorKeys = new cloudfront.KeyValueStore(this, 'VisitorKeyStore', {
      comment: 'dl_vid signing key',
    });
    const visitorCode = fs.readFileSync(path.join(ROOT, 'functions/visitor-id.js'), 'utf8')
      .replace(/__COOKIE_DOMAIN__/g, () => rootDomain);
    const visitorFunction = new cloudfront.Function(this, 'VisitorIdFunction', {
      functionName: VISITOR_FUNCTION_NAME,
      comment: 'Sets the signed dl_vid visitor cookie for traffic monitoring',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      keyValueStore: visitorKeys,
      code: cloudfront.FunctionCode.fromInline(Fn.join('', visitorCode.split('__KVS_ID__')
        .flatMap((part, i) => (i === 0 ? [part] : [visitorKeys.keyValueStoreId, part])))),
    });
    // CloudFront only adds CloudFront-Viewer-City to a request (and so to the visitor function's
    // event) when a policy on the behavior names it. Sites attach this to their default behavior.
    // Not part of the cache key, so caching is unaffected.
    const geoPolicy = new cloudfront.OriginRequestPolicy(this, 'GeoOriginRequestPolicy', {
      originRequestPolicyName: GEO_POLICY_NAME,
      comment: 'Adds CloudFront-Viewer-City so the visitor function can log the city',
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList('CloudFront-Viewer-City'),
      cookieBehavior: cloudfront.OriginRequestCookieBehavior.none(),
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.none(),
    });

    // ---------- Query layer ----------
    const resultsBucket = new s3.Bucket(this, 'AthenaResults', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [{ expiration: Duration.days(7) }],
    });

    const database = new glue.CfnDatabase(this, 'Database', {
      catalogId: this.account,
      databaseInput: { name: GLUE_DATABASE, description: 'Traffic logs for the dliu.com CloudFront sites' },
    });

    const table = new glue.CfnTable(this, 'LogsTable', {
      catalogId: this.account,
      databaseName: GLUE_DATABASE,
      tableInput: {
        name: GLUE_TABLE,
        tableType: 'EXTERNAL_TABLE',
        parameters: {
          'skip.header.line.count': '2',
          'projection.enabled': 'true',
          'projection.site.type': 'enum',
          'projection.site.values': props.sites.map((s) => s.key).join(','),
          'projection.dt.type': 'date',
          'projection.dt.format': 'yyyy-MM-dd',
          'projection.dt.range': '2026-01-01,NOW',
          'projection.dt.interval': '1',
          'projection.dt.interval.unit': 'DAYS',
          'storage.location.template': `s3://${logBucket.bucketName}/logs/site=` + '${site}/dt=${dt}/',
        },
        partitionKeys: [
          { name: 'site', type: 'string' },
          { name: 'dt', type: 'string' },
        ],
        storageDescriptor: {
          location: `s3://${logBucket.bucketName}/logs/`,
          columns: [...LOG_COLUMNS, ...ADDED_COLUMNS].map(([name, type]) => ({ name, type })),
          inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
          outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
          serdeInfo: {
            serializationLibrary: 'org.apache.hadoop.hive.serde2.lazy.LazySimpleSerDe',
            parameters: { 'field.delim': '\t', 'serialization.format': '\t' },
          },
        },
      },
    });
    table.addResourceDependency(database);

    // Days the daily merge (compact.js) has finished with: one file per site and day, bots removed, in a folder
    // per month, archive/month=<YYYY-MM>/<site>_<day>.gz. Athena pays per folder it lists, so a 90-day query
    // lists about 4 month folders instead of 90 x sites day folders. site and dt are columns in the file.
    const archiveTable = new glue.CfnTable(this, 'LogsArchiveTable', {
      catalogId: this.account,
      databaseName: GLUE_DATABASE,
      tableInput: {
        name: GLUE_ARCHIVE_TABLE,
        tableType: 'EXTERNAL_TABLE',
        parameters: {
          'skip.header.line.count': '2',
          'projection.enabled': 'true',
          'projection.month.type': 'date',
          'projection.month.format': 'yyyy-MM',
          'projection.month.range': '2026-01,NOW',
          'projection.month.interval': '1',
          'projection.month.interval.unit': 'MONTHS',
          'storage.location.template': `s3://${logBucket.bucketName}/archive/month=` + '${month}/',
        },
        partitionKeys: [{ name: 'month', type: 'string' }],
        storageDescriptor: {
          location: `s3://${logBucket.bucketName}/archive/`,
          columns: [...LOG_COLUMNS, ...ADDED_COLUMNS, ['site', 'string'], ['dt', 'string']].map(([name, type]) => ({ name, type })),
          inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
          outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
          serdeInfo: {
            serializationLibrary: 'org.apache.hadoop.hive.serde2.lazy.LazySimpleSerDe',
            parameters: { 'field.delim': '\t', 'serialization.format': '\t' },
          },
        },
      },
    });
    archiveTable.addResourceDependency(database);

    // JSON-lines tables written by the bot classifier (lambda/dashboard/bots.js), one folder per day.
    const jsonTable = (id: string, name: string, prefix: string, columns: Array<[string, string]>) => {
      const t = new glue.CfnTable(this, id, {
        catalogId: this.account,
        databaseName: GLUE_DATABASE,
        tableInput: {
          name,
          tableType: 'EXTERNAL_TABLE',
          parameters: {
            'projection.enabled': 'true',
            'projection.dt.type': 'date',
            'projection.dt.format': 'yyyy-MM-dd',
            'projection.dt.range': '2026-01-01,NOW',
            'projection.dt.interval': '1',
            'projection.dt.interval.unit': 'DAYS',
            'storage.location.template': `s3://${logBucket.bucketName}/${prefix}/dt=` + '${dt}/',
          },
          partitionKeys: [{ name: 'dt', type: 'string' }],
          storageDescriptor: {
            location: `s3://${logBucket.bucketName}/${prefix}/`,
            columns: columns.map(([colName, type]) => ({ name: colName, type })),
            inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
            outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
            serdeInfo: { serializationLibrary: 'org.openx.data.jsonserde.JsonSerDe' },
          },
        },
      });
      t.addResourceDependency(database);
      return t;
    };
    jsonTable('BotIpsTable', GLUE_BOTS_TABLE, 'bots', [['ip', 'string'], ['reason', 'string']]);
    jsonTable('IpReputationTable', GLUE_REPUTATION_TABLE, 'reputation', [
      ['ip', 'string'], ['score', 'int'], ['reports', 'int'], ['usage_type', 'string'], ['isp', 'string'],
      ['domain', 'string'], ['is_tor', 'boolean'], ['checked', 'string'],
    ]);
    jsonTable('IpCitiesTable', GLUE_CITIES_TABLE, 'cities', [['ip', 'string'], ['city', 'string']]);

    // The dashboard distribution's access logs (JSON lines, events/YYYY/MM/DD/), which hold the page script's
    // reports (cs_uri_stem /t/e). JSON keys are the CloudFront field names, mapped to column names.
    const eventsTable = new glue.CfnTable(this, 'PageEventsTable', {
      catalogId: this.account,
      databaseName: GLUE_DATABASE,
      tableInput: {
        name: GLUE_EVENTS_TABLE,
        tableType: 'EXTERNAL_TABLE',
        parameters: {
          'projection.enabled': 'true',
          'projection.dt.type': 'date',
          'projection.dt.format': 'yyyy/MM/dd',
          'projection.dt.range': '2026/11/01,NOW',
          'projection.dt.interval': '1',
          'projection.dt.interval.unit': 'DAYS',
          'storage.location.template': `s3://${logBucket.bucketName}/${EVENTS_PREFIX}/` + '${dt}/',
        },
        partitionKeys: [{ name: 'dt', type: 'string' }],
        storageDescriptor: {
          location: `s3://${logBucket.bucketName}/${EVENTS_PREFIX}/`,
          columns: EVENT_FIELDS.map(([name]) => ({ name, type: 'string' })),
          inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
          outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
          serdeInfo: {
            serializationLibrary: 'org.openx.data.jsonserde.JsonSerDe',
            parameters: {
              'case.insensitive': 'true',
              'ignore.malformed.json': 'true',
              ...Object.fromEntries(EVENT_FIELDS.map(([name, field]) => [`mapping.${name}`, field.toLowerCase()])),
            },
          },
        },
      },
    });
    eventsTable.addResourceDependency(database);
    // The collector's events: one JSON object per line; `d` holds the event's own fields as a JSON string.
    jsonTable('ContentEventsTable', GLUE_CONTENT_TABLE, `${CONTENT_PREFIX}/events`, CONTENT_COLUMNS);
    jsonTable('SignedVisitorsTable', GLUE_SIGNED_TABLE, SIGNED_PREFIX, [
      ['t', 'string'], ['vid', 'string'], ['uh', 'string'], ['app', 'string'], ['via', 'string'],
    ]);
    const glueResources = [
      this.formatArn({ service: 'glue', resource: 'catalog' }),
      this.formatArn({ service: 'glue', resource: 'database', resourceName: GLUE_DATABASE }),
      ...[GLUE_TABLE, GLUE_ARCHIVE_TABLE, GLUE_BOTS_TABLE, GLUE_REPUTATION_TABLE, GLUE_CITIES_TABLE, GLUE_EVENTS_TABLE,
        GLUE_CONTENT_TABLE, GLUE_SIGNED_TABLE].map((name) =>
        this.formatArn({ service: 'glue', resource: 'table', resourceName: `${GLUE_DATABASE}/${name}` })),
    ];

    const workGroup = new athena.CfnWorkGroup(this, 'WorkGroup', {
      name: ATHENA_WORKGROUP,
      description: 'Traffic dashboard queries',
      recursiveDeleteOption: true,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true,
        publishCloudWatchMetricsEnabled: false,
        bytesScannedCutoffPerQuery: 1024 * 1024 * 1024,
        engineVersion: { selectedEngineVersion: 'AUTO' },
        resultConfiguration: {
          outputLocation: `s3://${resultsBucket.bucketName}/results/`,
          encryptionConfiguration: { encryptionOption: 'SSE_S3' },
        },
      },
    });

    // ---------- Dashboard ----------
    const catalogSites = props.sites.filter((s) => s.catalog).map((s) => `${s.key}=${s.host}`).join(',');
    const dashboardHandler = new lambda.Function(this, 'DashboardHandler', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(ROOT, 'lambda/dashboard')),
      timeout: Duration.seconds(30),
      memorySize: 512,
      // The dashboard is public, so a flood of requests must not use up the Lambda concurrency the account's other
      // apps share, and its cost is capped: at most 20 x 512 MB x 1 hour (about $0.60) plus $0.20 per million calls.
      // A page loads about 10 parts at once; calls over the limit get 429.
      reservedConcurrentExecutions: 20,
      description: 'traffic dashboard API and Microsoft Entra sign-in',
      environment: {
        SITE_URL: siteUrl,
        ROOT_DOMAIN: rootDomain,
        SITES: props.sites.map((s) => `${s.key}=${s.host}`).join(','),
        GLUE_DATABASE,
        GLUE_TABLE,
        GLUE_ARCHIVE_TABLE,
        GLUE_BOTS_TABLE,
        GLUE_REPUTATION_TABLE,
        GLUE_CITIES_TABLE,
        GLUE_EVENTS_TABLE,
        GLUE_CONTENT_TABLE,
        GLUE_SIGNED_TABLE,
        ATHENA_WORKGROUP,
        PARAMETER_PREFIX,
        TENANT_PARAMETER,
        HOSTING_BUCKET: logBucket.bucketName,
        BOTS_BUCKET: logBucket.bucketName,
        CATALOG_BUCKET: logBucket.bucketName,
        CATALOG_SITES: catalogSites,
        VISITOR_KEY_PARAMETER,
        SIGNED_BUCKET: logBucket.bucketName,
      },
      logGroup: new logs.LogGroup(this, 'DashboardLogs', {
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });

    const workGroupArn = this.formatArn({ service: 'athena', resource: 'workgroup', resourceName: ATHENA_WORKGROUP });
    const athenaQuery = new iam.PolicyStatement({
      actions: ['athena:StartQueryExecution', 'athena:GetQueryExecution', 'athena:GetQueryResults', 'athena:StopQueryExecution'],
      resources: [workGroupArn],
    });
    const glueRead = new iam.PolicyStatement({
      actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetPartition', 'glue:GetPartitions'],
      resources: glueResources,
    });
    dashboardHandler.addToRolePolicy(glueRead);
    dashboardHandler.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameters'],
      resources: [
        this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: PARAMETER_PREFIX.slice(1) + '/*' }),
        this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: TENANT_PARAMETER.slice(1) }),
      ],
    }));
    dashboardHandler.addToRolePolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt'],
      resources: ['*'],
      conditions: { StringEquals: { 'kms:ViaService': `ssm.${this.region}.amazonaws.com` } },
    }));
    dashboardHandler.addToRolePolicy(athenaQuery);
    logBucket.grantRead(dashboardHandler, 'logs/*');
    logBucket.grantRead(dashboardHandler, 'archive/*');
    logBucket.grantRead(dashboardHandler, `${CONTENT_PREFIX}/events/*`);
    logBucket.grantRead(dashboardHandler, `${SIGNED_PREFIX}/*`);
    logBucket.grantPut(dashboardHandler, `${SIGNED_PREFIX}/*`);

    // ---------- Signed-in browsers ----------
    // Invoked directly by other apps' servers (the Blog's /auth/callback) with { v: 1, app, vid, prev?, tid, oid };
    // no URL, so only principals granted lambda:InvokeFunction can call it. It writes one mark and returns.
    const signedIn = new lambda.Function(this, 'SignedInFunction', {
      functionName: SIGNED_IN_FUNCTION_NAME,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'signed.handler',
      code: lambda.Code.fromAsset(path.join(ROOT, 'lambda/dashboard')),
      timeout: Duration.seconds(10),
      memorySize: 256,
      reservedConcurrentExecutions: 2,
      description: 'Records a browser in which someone signed in to a dliu.com app (pseudonymous)',
      environment: { VISITOR_KEY_PARAMETER, SIGNED_BUCKET: logBucket.bucketName },
      logGroup: new logs.LogGroup(this, 'SignedInLogs', {
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    logBucket.grantPut(signedIn, `${SIGNED_PREFIX}/*`);
    signedIn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameters'],
      resources: [this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: VISITOR_KEY_PARAMETER.slice(1) })],
    }));
    signedIn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt'],
      resources: ['*'],
      conditions: { StringEquals: { 'kms:ViaService': `ssm.${this.region}.amazonaws.com` } },
    }));
    logBucket.grantRead(dashboardHandler, HOSTING_KEY);
    logBucket.grantRead(dashboardHandler, 'bots/*');
    logBucket.grantRead(dashboardHandler, 'reputation/*');
    logBucket.grantRead(dashboardHandler, 'cities/*');
    logBucket.grantRead(dashboardHandler, 'catalog/*');
    logBucket.grantRead(dashboardHandler, `${EVENTS_PREFIX}/*`);
    resultsBucket.grantReadWrite(dashboardHandler);

    // Weekly refresh of the cloud/hosting network list (ASNs counted as bots) from public lists.
    const hostingUpdater = new lambda.Function(this, 'HostingListUpdater', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'hosting.update',
      code: lambda.Code.fromAsset(path.join(ROOT, 'lambda/dashboard')),
      timeout: Duration.seconds(60),
      memorySize: 256,
      description: 'Refreshes the hosting network (ASN) list the dashboard counts as bots',
      environment: { HOSTING_BUCKET: logBucket.bucketName },
      logGroup: new logs.LogGroup(this, 'HostingListUpdaterLogs', {
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    logBucket.grantPut(hostingUpdater, HOSTING_KEY);
    // Reads the last copy, to refuse an update that adds too many networks at once.
    logBucket.grantRead(hostingUpdater, HOSTING_KEY);
    new events.Rule(this, 'HostingListWeekly', {
      description: 'Refresh the hosting network list every Monday',
      schedule: events.Schedule.cron({ weekDay: 'MON', hour: '4', minute: '0' }),
      targets: [new eventTargets.LambdaFunction(hostingUpdater, { retryAttempts: 2 })],
    });

    // Content titles: every 6 hours, fetch the configured sites' content catalogs (only those URLs) into catalog/.
    const catalogUpdater = new lambda.Function(this, 'ContentCatalogUpdater', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'catalog.update',
      code: lambda.Code.fromAsset(path.join(ROOT, 'lambda/dashboard')),
      timeout: Duration.seconds(60),
      memorySize: 256,
      description: 'Fetches the content catalogs (titles) the dashboard shows in content reports',
      environment: { CATALOG_BUCKET: logBucket.bucketName, CATALOG_SITES: catalogSites },
      logGroup: new logs.LogGroup(this, 'ContentCatalogUpdaterLogs', {
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    logBucket.grantPut(catalogUpdater, 'catalog/*');
    new events.Rule(this, 'ContentCatalogSchedule', {
      description: 'Refresh the content catalogs every 6 hours',
      schedule: events.Schedule.cron({ hour: '0/6', minute: '10' }),
      targets: [new eventTargets.LambdaFunction(catalogUpdater, { retryAttempts: 2 })],
    });

    // Monthly download of DB-IP's free city database (CC BY 4.0), for cities CloudFront did not give (geo.js).
    // DB-IP publishes each month's on the 1st; the job keeps last month's until the new one is out.
    const geoUpdater = new lambda.Function(this, 'CityDatabaseUpdater', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'geo.update',
      code: lambda.Code.fromAsset(path.join(ROOT, 'lambda/dashboard')),
      timeout: Duration.minutes(10),
      memorySize: 1024,
      description: 'Downloads the DB-IP City Lite database each month for the city fill-in',
      environment: { GEO_BUCKET: logBucket.bucketName },
      logGroup: new logs.LogGroup(this, 'CityDatabaseUpdaterLogs', {
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    logBucket.grantRead(geoUpdater, 'geodb/*');
    logBucket.grantPut(geoUpdater, 'geodb/*');
    new events.Rule(this, 'CityDatabaseMonthly', {
      description: 'Download this month\'s DB-IP city database (retried on the following days if not out yet)',
      schedule: events.Schedule.cron({ day: '2-4', hour: '3', minute: '0' }),
      targets: [new eventTargets.LambdaFunction(geoUpdater, { retryAttempts: 2 })],
    });

    // Bot classifier, every 6 hours: per-day bot verdicts for each IP, with AbuseIPDB lookups (bots.js). It reads
    // each log file once, keeping running counts in bot-state/ (bot-state.js).
    const botClassifier = new lambda.Function(this, 'BotClassifier', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'bots.update',
      code: lambda.Code.fromAsset(path.join(ROOT, 'lambda/dashboard')),
      timeout: Duration.minutes(15),
      // Room for the DB-IP city database (about 130 MB), read into memory for the city fill-in (geo.js).
      memorySize: 1024,
      description: 'Judges which IPs were bots each day (hosting network, scanner, AbuseIPDB, headless)',
      environment: {
        GLUE_DATABASE,
        GLUE_TABLE,
        GLUE_ARCHIVE_TABLE,
        GLUE_BOTS_TABLE,
        GLUE_REPUTATION_TABLE,
        GLUE_CITIES_TABLE,
        ATHENA_WORKGROUP,
        PARAMETER_PREFIX,
        HOSTING_BUCKET: logBucket.bucketName,
        BOTS_BUCKET: logBucket.bucketName,
        GEO_BUCKET: logBucket.bucketName,
        SITES: props.sites.map((s) => `${s.key}=${s.host}`).join(','),
      },
      logGroup: new logs.LogGroup(this, 'BotClassifierLogs', {
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    botClassifier.addToRolePolicy(athenaQuery);
    botClassifier.addToRolePolicy(glueRead);
    botClassifier.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: PARAMETER_PREFIX.slice(1) + '/abuseipdb-api-key' })],
    }));
    botClassifier.addToRolePolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt'],
      resources: ['*'],
      conditions: { StringEquals: { 'kms:ViaService': `ssm.${this.region}.amazonaws.com` } },
    }));
    logBucket.grantRead(botClassifier, 'logs/*');
    logBucket.grantRead(botClassifier, HOSTING_KEY);
    logBucket.grantReadWrite(botClassifier, 'bots/*');
    logBucket.grantReadWrite(botClassifier, 'reputation/*');
    logBucket.grantReadWrite(botClassifier, 'abuseipdb/runs/*');
    logBucket.grantReadWrite(botClassifier, 'bot-state/*');
    logBucket.grantRead(botClassifier, 'geodb/*');
    logBucket.grantReadWrite(botClassifier, 'cities/*');
    resultsBucket.grantReadWrite(botClassifier);
    new events.Rule(this, 'BotClassifierSchedule', {
      description: 'Judge today\'s and the last 3 days\' IPs as bots or people, every 6 hours',
      schedule: events.Schedule.cron({ hour: '0/6', minute: '30' }),
      targets: [new eventTargets.LambdaFunction(botClassifier, { retryAttempts: 2 })],
    });
    // The dashboard's "Check bots now" button starts a run and reads its status.
    botClassifier.grantInvoke(dashboardHandler);
    logBucket.grantPut(dashboardHandler, 'bots/status.json');
    dashboardHandler.addEnvironment('BOTS_FUNCTION', botClassifier.functionName);
    // /health (lambda/dashboard/health.js) reads how often the partitioner ran: one CloudWatch metric. CloudWatch
    // has no resource-level permissions for GetMetricStatistics, so the resource is '*'; it is read only.
    dashboardHandler.addEnvironment('PARTITIONER_FUNCTION', partitioner.functionName);
    dashboardHandler.addToRolePolicy(new iam.PolicyStatement({ actions: ['cloudwatch:GetMetricStatistics'], resources: ['*'] }));
    // The /abuse-check page reads the AbuseIPDB run history.
    logBucket.grantRead(dashboardHandler, 'abuseipdb/*');
    logBucket.grantRead(dashboardHandler, 'reputation/*');

    // Daily log merge (compact.js): once the bot check has finished with a day (after 3 days), that day's
    // files become one file per site in archive/month=<YYYY-MM>/ and bots' requests are deleted. Athena is
    // paid per file it reads and per folder it lists. It writes only archive/* and deletes only logs/*.
    const logMerge = new lambda.Function(this, 'LogMerge', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'compact.update',
      code: lambda.Code.fromAsset(path.join(ROOT, 'lambda/dashboard')),
      timeout: Duration.minutes(15),
      memorySize: 1024,
      description: 'Merges each site\'s day of logs into one file and deletes bots\' requests, after the bot check',
      environment: {
        SITES: props.sites.map((s) => `${s.key}=${s.host}`).join(','),
        LOGS_BUCKET: logBucket.bucketName,
      },
      logGroup: new logs.LogGroup(this, 'LogMergeLogs', {
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    logBucket.grantRead(logMerge, 'logs/*');
    logBucket.grantDelete(logMerge, 'logs/*');
    logBucket.grantRead(logMerge, 'bots/*');
    logBucket.grantRead(logMerge, 'archive/*');
    logBucket.grantPut(logMerge, 'archive/*');
    new events.Rule(this, 'LogMergeDaily', {
      description: 'Merge the logs of days the bot check has finished with',
      schedule: events.Schedule.cron({ hour: '1', minute: '30' }),
      targets: [new eventTargets.LambdaFunction(logMerge, { retryAttempts: 2 })],
    });

    const functionUrl = dashboardHandler.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });
    const tenantId = ssm.StringParameter.valueForStringParameter(this, TENANT_PARAMETER);
    const audience = ssm.StringParameter.valueForStringParameter(this, '/dliu/api-app-id');
    const httpApi = new apigateway.HttpApi(this, 'MicrosoftApi', {
      description: 'Read-only Traffic dashboard API for Microsoft delegated tokens',
    });
    const authorizer = new authorizers.HttpJwtAuthorizer('MicrosoftJwt',
      Fn.join('', ['https://login.microsoftonline.com/', tenantId, '/v2.0']), { jwtAudience: [audience] });
    const integration = new integrations.HttpLambdaIntegration('TrafficApi', dashboardHandler);
    for (const route of API_ROUTES) {
      httpApi.addRoutes({
        path: route,
        methods: [apigateway.HttpMethod.GET],
        integration,
        authorizer,
        authorizationScopes: ['traffic.read'],
      });
    }
    (httpApi.defaultStage!.node.defaultChild as apigateway.CfnStage).defaultRouteSettings = {
      throttlingRateLimit: 2,
      throttlingBurstLimit: 5,
    };
    dashboardHandler.addEnvironment('API_GATEWAY_ID', httpApi.apiId);
    dashboardHandler.addEnvironment('API_TENANT_ID', tenantId);
    dashboardHandler.addEnvironment('API_AUDIENCE', audience);
    dashboardHandler.addEnvironment('API_CLIENT_ID', audience);
    new CfnOutput(this, 'MicrosoftApiUrl', { value: httpApi.apiEndpoint });

    const siteBucket = new s3.Bucket(this, 'DashboardBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // Public statistics: totals only, pre-computed into stats/<range>.json in the dashboard bucket, so
    // visitors who are not signed in read static files and never start an Athena query (public-stats.js).
    const publicStats = new lambda.Function(this, 'PublicStats', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'public-stats.update',
      code: lambda.Code.fromAsset(path.join(ROOT, 'lambda/dashboard')),
      timeout: Duration.minutes(5),
      memorySize: 512,
      description: 'Writes the public traffic totals (no IPs or visitor IDs) to the dashboard bucket',
      environment: {
        SITES: props.sites.map((s) => `${s.key}=${s.host}`).join(','),
        PRIVATE_SITES: props.sites.filter((s) => s.private).map((s) => s.key).join(','),
        GLUE_DATABASE,
        GLUE_TABLE,
        GLUE_ARCHIVE_TABLE,
        GLUE_BOTS_TABLE,
        GLUE_REPUTATION_TABLE,
        ATHENA_WORKGROUP,
        STATS_BUCKET: siteBucket.bucketName,
      },
      logGroup: new logs.LogGroup(this, 'PublicStatsLogs', {
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    publicStats.addToRolePolicy(athenaQuery);
    publicStats.addToRolePolicy(glueRead);
    logBucket.grantRead(publicStats, 'logs/*');
    logBucket.grantRead(publicStats, 'archive/*');
    logBucket.grantRead(publicStats, 'bots/*');
    resultsBucket.grantReadWrite(publicStats);
    siteBucket.grantPut(publicStats, 'stats/*');
    // /health checks when the 7-day totals were last written (HeadObject of that one file).
    dashboardHandler.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [siteBucket.arnForObjects('stats/7d.json')] }));
    dashboardHandler.addEnvironment('SITE_BUCKET', siteBucket.bucketName);
    // Guests see 7, 30 and 90 whole days ending yesterday, refreshed once a day after the bot check (00:30)
    // and the log merge (01:30). Athena is paid per log file read, so a daily refresh costs cents a month.
    new events.Rule(this, 'PublicStatsDaily', {
      description: 'Refresh the public traffic totals (7d, 30d, 90d)',
      schedule: events.Schedule.cron({ hour: '2', minute: '0' }),
      targets: [new eventTargets.LambdaFunction(publicStats, {
        retryAttempts: 1,
        event: events.RuleTargetInput.fromObject({ ranges: ['7d', '30d', '90d'] }),
      })],
    });

    // CloudFront requires its certificate in us-east-1 (same pattern as the other sites).
    const certificate = new acm.DnsValidatedCertificate(this, 'DashboardCertificate', {
      domainName,
      hostedZone,
      region: 'us-east-1',
    });

    const headers = new cloudfront.ResponseHeadersPolicy(this, 'DashboardHeaders', {
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          contentSecurityPolicy: "default-src 'self'; script-src 'self'; style-src 'self' https://files.dliu.com/dliu.com/ui/; img-src 'self' data: https://files.dliu.com/dliu.com/; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: false, override: true },
      },
      customHeadersBehavior: {
        customHeaders: [
          { header: 'X-Robots-Tag', value: 'noindex, nofollow', override: true },
          { header: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()', override: true },
          { header: 'Cross-Origin-Opener-Policy', value: 'same-origin', override: true },
        ],
      },
    });

    const lambdaBehavior: cloudfront.BehaviorOptions = {
      origin: origins.FunctionUrlOrigin.withOriginAccessControl(functionUrl, { readTimeout: Duration.seconds(30) }),
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: headers,
    };

    // status.dliu.com's /health: no cookies, headers or query string reach the Lambda, and CloudFront keeps the answer
    // for 60 seconds, so the checks behind it run at most about once a minute however often it is requested.
    const healthCache = new cloudfront.CachePolicy(this, 'HealthCache', {
      comment: 'traffic /health: cached 60 s, keyed on nothing',
      minTtl: Duration.seconds(60),
      defaultTtl: Duration.seconds(60),
      maxTtl: Duration.seconds(60),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
      headerBehavior: cloudfront.CacheHeaderBehavior.none(),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.none(),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });
    const healthBehavior: cloudfront.BehaviorOptions = {
      origin: origins.FunctionUrlOrigin.withOriginAccessControl(functionUrl, { readTimeout: Duration.seconds(10) }),
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      cachePolicy: healthCache,
      responseHeadersPolicy: headers,
      compress: true,
    };

    const pagesFunction = new cloudfront.Function(this, 'DashboardPagesFunction', {
      comment: 'Serves the dashboard pages (/docs, /bots, /site...); old docs URLs redirect to /docs',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromFile({ filePath: path.join(ROOT, 'functions/dashboard-pages.js') }),
    });

    // The legacy page/video reports (/t/e, /t/v), answered and logged at the edge, and the cheap checks in front
    // of the collector (/t/events), which only lets a POST through from a known site (functions/page-events.js).
    const pageEventsFunction = new cloudfront.Function(this, 'PageEventsFunction', {
      comment: 'Logs page (/t/e) and video (/t/v) reports; checks /t/events before the collector',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(pageEventsSource(props.sites)),
    });

    // ---------- Content event collector (/t/events) ----------
    // Firehose batches the events into S3 (5 minutes or 5 MB), so a busy page costs one PUT per batch, not per event.
    const firehoseRole = new iam.Role(this, 'ContentFirehoseRole', {
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
    });
    logBucket.grantPut(firehoseRole, `${CONTENT_PREFIX}/*`);
    firehoseRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:AbortMultipartUpload', 's3:GetBucketLocation', 's3:ListBucket', 's3:ListBucketMultipartUploads'],
      resources: [logBucket.bucketArn, logBucket.arnForObjects(`${CONTENT_PREFIX}/*`)],
    }));
    const stream = new firehose.CfnDeliveryStream(this, 'ContentEventsStream', {
      deliveryStreamType: 'DirectPut',
      extendedS3DestinationConfiguration: {
        bucketArn: logBucket.bucketArn,
        roleArn: firehoseRole.roleArn,
        prefix: `${CONTENT_PREFIX}/events/dt=!{timestamp:yyyy-MM-dd}/`,
        errorOutputPrefix: `${CONTENT_PREFIX}/errors/!{firehose:error-output-type}/dt=!{timestamp:yyyy-MM-dd}/`,
        bufferingHints: { intervalInSeconds: 300, sizeInMBs: 5 },
        compressionFormat: 'GZIP',
      },
    });
    stream.node.addDependency(firehoseRole);

    // CloudFront adds this header on the way to the collector; a direct call to the function URL lacks it and gets
    // 403. It is the stack's random ID, which is not published anywhere.
    const originSecret = Fn.select(2, Fn.split('/', this.stackId));
    const collector = new lambda.Function(this, 'ContentCollector', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(ROOT, 'lambda/collector')),
      timeout: Duration.seconds(10),
      memorySize: 256,
      // Caps cost and the share of the account's concurrency a flood can take: calls over the limit get 429 at the
      // function URL (the browser ignores it; nothing waits for the answer).
      reservedConcurrentExecutions: 5,
      description: 'Checks and records content events from the page script (/t/events)',
      environment: {
        SITES: props.sites.map((s) => `${s.key}=${s.host}`).join(','),
        STREAM_NAME: stream.ref,
        FALLBACK_BUCKET: logBucket.bucketName,
        ORIGIN_SECRET: originSecret,
        VISITOR_KEY_PARAMETER,
      },
      logGroup: new logs.LogGroup(this, 'CollectorLogs', {
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    collector.addToRolePolicy(new iam.PolicyStatement({ actions: ['firehose:PutRecord'], resources: [stream.attrArn] }));
    collector.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: VISITOR_KEY_PARAMETER.slice(1) })],
    }));
    collector.addToRolePolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt'],
      resources: ['*'],
      conditions: { StringEquals: { 'kms:ViaService': `ssm.${this.region}.amazonaws.com` } },
    }));
    logBucket.grantPut(collector, `${CONTENT_PREFIX}/failed/*`);
    const collectorUrl = collector.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    // Function URLs need both permissions; CDK adds only InvokeFunctionUrl. The header check above keeps it private.
    collector.addPermission('PublicInvokeViaUrl', {
      principal: new iam.AnyPrincipal(),
      action: 'lambda:InvokeFunction',
      invokedViaFunctionUrl: true,
    });
    const collectorPolicy = new cloudfront.OriginRequestPolicy(this, 'CollectorOriginRequestPolicy', {
      comment: 'traffic /t/events: the visitor cookies, viewer facts and the site parameter',
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList('CloudFront-Viewer-Address', 'CloudFront-Viewer-Country',
        'CloudFront-Viewer-ASN', 'User-Agent', 'Origin'),
      cookieBehavior: cloudfront.OriginRequestCookieBehavior.allowList('dl_vid', 'dl_evid'),
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.allowList('h'),
    });

    // Monitoring: Failed means events were lost (Firehose and the S3 fallback both failed); Rejected spikes mean a
    // broken producer or abuse; throttles mean the concurrency cap is reached.
    const collectorMetric = (name: string) => new cloudwatch.Metric({
      namespace: 'DliuTraffic/Collector', metricName: name, statistic: 'Sum', period: Duration.minutes(5),
    });
    new cloudwatch.Alarm(this, 'CollectorFailedAlarm', {
      alarmDescription: 'Content events were lost: Firehose and the S3 fallback both failed',
      metric: collectorMetric('Failed'),
      threshold: 1,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    new cloudwatch.Alarm(this, 'CollectorErrorsAlarm', {
      alarmDescription: 'The content collector Lambda is failing or throttled',
      metric: new cloudwatch.MathExpression({
        expression: 'e + t',
        usingMetrics: { e: collector.metricErrors({ period: Duration.minutes(5) }), t: collector.metricThrottles({ period: Duration.minutes(5) }) },
        period: Duration.minutes(5),
      }),
      threshold: 10,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    // A cost guard: about 100,000 calls a day is far above today's traffic and still costs well under $1 a day.
    new cloudwatch.Alarm(this, 'CollectorVolumeAlarm', {
      alarmDescription: 'Unusually many /t/events calls (cost guard): over 100,000 in a day',
      metric: collector.metricInvocations({ period: Duration.days(1) }),
      threshold: 100000,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    new cloudwatch.Alarm(this, 'CollectorRejectedAlarm', {
      alarmDescription: 'Many content events rejected: a broken producer or junk traffic',
      metric: collectorMetric('Rejected'),
      threshold: 500,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const siteOrigin = origins.S3BucketOrigin.withOriginAccessControl(siteBucket);
    const distribution = new cloudfront.Distribution(this, 'DashboardDistribution', {
      comment: 'traffic dashboard',
      defaultBehavior: {
        origin: siteOrigin,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
        compress: true,
        functionAssociations: [{ function: pagesFunction, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      additionalBehaviors: {
        // POST is used only by /api/bots/run; the Lambda answers 405 to other non-GET calls.
        'api/*': { ...lambdaBehavior, allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL },
        'auth/*': lambdaBehavior,
        health: healthBehavior,
        // The page script, a file in the bucket; sites load it on every page, so the edge keeps it.
        't/s.js': {
          origin: siteOrigin,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          compress: true,
        },
        // Content events: checked by the page-events function, then recorded by the collector.
        't/events': {
          origin: new origins.FunctionUrlOrigin(collectorUrl, {
            readTimeout: Duration.seconds(10),
            customHeaders: { 'x-dl-origin': originSecret },
          }),
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: collectorPolicy,
          functionAssociations: [{ function: pageEventsFunction, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
        },
        // The legacy page/video beacons (sendBeacon POSTs); the function answers every request itself.
        't/*': {
          origin: siteOrigin,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          compress: true,
          functionAssociations: [{ function: pageEventsFunction, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
        },
      },
      domainNames: [domainName],
      certificate,
      defaultRootObject: 'index.html',
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      // Every edge location (most readers are in Europe and Asia) and HTTP/3; within the free allowance.
      priceClass: cloudfront.PriceClass.PRICE_CLASS_ALL,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
    });
    this.dashboardDistributionId = distribution.distributionId;

    // Automatic clearing, for stats/ only: PublicStats is its only writer and clears /stats/* (one path) after each
    // refresh, about 30 paths a month. Web files are cleared by the deploy (/*); the log bucket is not served.
    publicStats.addEnvironment('DISTRIBUTION_ID', distribution.distributionId);
    distribution.grantCreateInvalidation(publicStats);

    // New function URLs require both invoke permissions. CDK adds InvokeFunctionUrl.
    dashboardHandler.addPermission('CloudFrontInvokeFunction', {
      principal: new iam.ServicePrincipal('cloudfront.amazonaws.com'),
      action: 'lambda:InvokeFunction',
      sourceArn: distribution.distributionArn,
      invokedViaFunctionUrl: true,
    });

    // Browsers revalidate every dashboard file on every load (a 304 when unchanged), so a deploy shows up at
    // once and a new page never runs old scripts. The public statistics are written by the PublicStats
    // function and are left out, so a deploy never deletes them. Each deployment only syncs (and prunes) its
    // own files, and each invalidates the distribution.
    new s3deploy.BucketDeployment(this, 'DashboardContent', {
      sources: [s3deploy.Source.asset(path.join(ROOT, 'web'))],
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ['/*'],
      exclude: ['*'],
      include: ['*.html'],
      cacheControl: [s3deploy.CacheControl.noCache()],
    });
    // Scripts and styles: the edge also keeps them for a day (every deploy invalidates it), so a revalidation
    // is answered at the edge instead of from S3.
    new s3deploy.BucketDeployment(this, 'DashboardAssets', {
      sources: [s3deploy.Source.asset(path.join(ROOT, 'web'))],
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ['/*'],
      exclude: ['stats/*', 't/*', '*.html', '*.md'],
      cacheControl: [s3deploy.CacheControl.setPublic(), s3deploy.CacheControl.maxAge(Duration.seconds(0)),
        s3deploy.CacheControl.mustRevalidate(), s3deploy.CacheControl.sMaxAge(Duration.days(1))],
    });

    // The page script: an hour at the edge and in browsers, so a change reaches every page within about an hour.
    new s3deploy.BucketDeployment(this, 'PageScript', {
      sources: [s3deploy.Source.data('t/s.js', pageScriptSource())],
      destinationBucket: siteBucket,
      prune: false,
      exclude: ['*'],
      include: ['t/s.js'],
      distribution,
      distributionPaths: ['/t/s.js'],
      contentType: 'application/javascript; charset=utf-8',
      cacheControl: [s3deploy.CacheControl.setPublic(), s3deploy.CacheControl.maxAge(Duration.hours(1))],
    });

    // /docs/health.md (web/docs-health.md) for machines, as Markdown; revalidated on every load like the pages.
    new s3deploy.BucketDeployment(this, 'DashboardMarkdown', {
      sources: [s3deploy.Source.asset(path.join(ROOT, 'web'))],
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ['/*'],
      exclude: ['*'],
      include: ['*.md'],
      contentType: 'text/markdown; charset=utf-8',
      cacheControl: [s3deploy.CacheControl.noCache()],
    });

    new route53.ARecord(this, 'DashboardAliasRecord', {
      recordName: subdomain,
      zone: hostedZone,
      target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution)),
    });
    new route53.AaaaRecord(this, 'DashboardAliasIpv6Record', {
      recordName: subdomain,
      zone: hostedZone,
      target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution)),
    });

    // ---------- Exports consumed by the site stacks ----------
    new CfnOutput(this, 'TrafficLogBucketName', {
      value: logBucket.bucketName,
      exportName: 'TrafficLogBucketName',
      description: 'Bucket for CloudFront standard logs. Sites log to raw/<site>/ with cookies included.',
    });
    new CfnOutput(this, 'TrafficVisitorFunctionArn', {
      value: visitorFunction.functionArn,
      exportName: 'TrafficVisitorFunctionArn',
      description: 'CloudFront Function to attach at viewer-response on each site default behavior.',
    });
    new CfnOutput(this, 'TrafficGeoOriginRequestPolicyId', {
      value: geoPolicy.originRequestPolicyId,
      exportName: 'TrafficGeoOriginRequestPolicyId',
      description: 'Origin request policy to attach on each site default behavior so the visitor function can log the city.',
    });
    new CfnOutput(this, 'DashboardUrl', { value: siteUrl });
    new CfnOutput(this, 'VisitorKeyStoreArn', { value: visitorKeys.keyValueStoreArn });
    new CfnOutput(this, 'CollectorFunctionName', { value: collector.functionName });
    new CfnOutput(this, 'ContentStreamName', { value: stream.ref });
    new CfnOutput(this, 'AuthRedirectUri', { value: Fn.join('', [siteUrl, '/auth/callback']) });
    new CfnOutput(this, 'AthenaWorkGroup', { value: workGroup.name });
    new CfnOutput(this, 'DashboardFunctionName', { value: dashboardHandler.functionName });
    new CfnOutput(this, 'HostingListFunctionName', { value: hostingUpdater.functionName });
    new CfnOutput(this, 'CityDatabaseFunctionName', { value: geoUpdater.functionName });
    new CfnOutput(this, 'BotClassifierFunctionName', { value: botClassifier.functionName });
    new CfnOutput(this, 'PublicStatsFunctionName', { value: publicStats.functionName });
    new CfnOutput(this, 'LogMergeFunctionName', { value: logMerge.functionName });
  }
}
