import { readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it, expect, beforeAll } from 'vitest'
import * as cdk from 'aws-cdk-lib'
import { Match, Template } from 'aws-cdk-lib/assertions'
import { MonitoringStack } from '../lib/monitoring-stack.js'

let app: cdk.App
let template: Template

beforeAll(() => {
  app = new cdk.App()
  const stack = new MonitoringStack(app, 'Test', {
    env: { account: '111111111111', region: 'us-east-1' },
    reportEmail: 'report@example.com',
    alertEmail: 'alerts@example.com',
    distributionId: 'EDISTRIBUTION',
    subscribeApiUrl: 'https://api.example.com',
    deployUserName: 'deploy-user',
  })
  template = Template.fromStack(stack)
})

const alertsTopic = { Ref: Match.stringLikeRegexp('^AlertsTopic') }

describe('topics', () => {
  it('creates the report and alerts topics with email subscriptions', () => {
    template.hasResourceProperties('AWS::SNS::Topic', { TopicName: 'forkzero-daily-report' })
    template.hasResourceProperties('AWS::SNS::Topic', { TopicName: 'forkzero-alerts' })
    template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'report@example.com' })
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'alerts@example.com',
      TopicArn: alertsTopic,
    })
  })
})

describe('functions', () => {
  it('deploys the daily report and monitor from the shared package', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'forkzero-daily-report',
      Handler: 'analytics-report/index.handler',
      Runtime: 'nodejs22.x',
      Environment: {
        Variables: Match.objectLike({ DISTRIBUTION_ID: 'EDISTRIBUTION', ATHENA_DATABASE: 'forkzero' }),
      },
    })
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'forkzero-monitor',
      Handler: 'analytics-report/monitor.handler',
      Runtime: 'nodejs22.x',
      Environment: {
        Variables: Match.objectLike({ SUBSCRIBE_API_URL: 'https://api.example.com' }),
      },
    })
  })

  it('packages only the Lambda code and the CloudFront files the drift check reads', () => {
    const assembly = app.synth()
    const assetDirs = readdirSync(assembly.directory).filter((d) => d.startsWith('asset.'))
    expect(assetDirs).toHaveLength(1)
    const root = join(assembly.directory, assetDirs[0])
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) walk(path)
        else files.push(relative(root, path))
      }
    }
    walk(root)
    expect(files.sort()).toEqual([
      'analytics-report/checks.mjs',
      'analytics-report/index.mjs',
      'analytics-report/monitor.mjs',
      'analytics-report/usage.mjs',
      'cloudfront-site-paths.json',
      'cloudfront-url-rewrite.js',
    ])
  })

  it('keeps logs for a month', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/aws/lambda/forkzero-monitor',
      RetentionInDays: 30,
    })
  })
})

describe('schedules', () => {
  it('runs the report daily at 10:00 UTC and the monitor every 5 minutes', () => {
    template.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'cron(0 10 * * ? *)' })
    template.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(5 minutes)' })
  })
})

describe('alarms', () => {
  it.each([
    ['forkzero-health-checks-failing', 'FailingChecks'],
    ['forkzero-monitor-not-running', 'ChecksRun'],
    ['forkzero-daily-report-failed', 'Errors'],
  ])('%s alerts on failure and recovery', (alarmName, metricName) => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: alarmName,
      MetricName: metricName,
      AlarmActions: [alertsTopic],
      OKActions: [alertsTopic],
    })
  })

  it('treats a silent monitor as broken', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'forkzero-monitor-not-running',
      TreatMissingData: 'breaching',
    })
  })
})

describe('permissions', () => {
  it('lets the monitor publish metrics only in its namespace', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'cloudwatch:PutMetricData',
            Condition: { StringEquals: { 'cloudwatch:namespace': 'Forkzero/Monitor' } },
          }),
        ]),
      },
    })
  })

  it('scopes CloudFront reads to the URL function and the distribution', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ['cloudfront:GetFunction', 'cloudfront:GetDistributionConfig'],
            Resource: [
              'arn:aws:cloudfront::111111111111:function/forkzero-url-rewrite',
              'arn:aws:cloudfront::111111111111:distribution/EDISTRIBUTION',
            ],
          }),
        ]),
      },
    })
  })

  it('lets the GitHub Actions deploy user publish alerts', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyName: 'forkzero-ai-alerts-publish',
      Users: ['deploy-user'],
      PolicyDocument: {
        Statement: [Match.objectLike({ Action: 'sns:Publish', Resource: alertsTopic })],
      },
    })
  })
})

describe('analytics read-only role', () => {
  const roleStatements = () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy')).filter((p) =>
      JSON.stringify(p.Properties.Roles ?? []).includes('AnalyticsReadOnlyRole'),
    )
    expect(policies).toHaveLength(1)
    return policies[0].Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: string | string[] }[]
  }
  const asList = (v: string | string[]) => (Array.isArray(v) ? v : [v])

  it('can only be assumed by SSO roles in this account', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'forkzero-analytics-readonly',
      MaxSessionDuration: 3600,
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: 'sts:AssumeRole',
            Principal: { AWS: Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([':iam::111111111111:root'])]) }) },
            Condition: {
              ArnLike: { 'aws:PrincipalArn': 'arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/*' },
            },
          }),
        ],
      },
    })
  })

  it('reads the catalog and logs, and writes only to the results bucket', () => {
    const statements = roleStatements()
    const actions = statements.flatMap((s) => asList(s.Action))
    expect(actions.every((a) => /^(athena|glue|s3):/.test(a) && !a.includes('*'))).toBe(true)
    expect(actions.filter((a) => a.startsWith('glue:')).every((a) => a.startsWith('glue:Get'))).toBe(true)

    const writes = statements.filter((s) => asList(s.Action).some((a) => /^s3:(Put|Delete|Abort)/.test(a)))
    expect(writes.flatMap((s) => asList(s.Resource))).toEqual([
      'arn:aws:s3:::forkzero-athena-results',
      'arn:aws:s3:::forkzero-athena-results/*',
    ])
    expect(actions.some((a) => a.startsWith('s3:Delete'))).toBe(false)
  })

  it('is an output, so the profile can be configured from it', () => {
    template.hasOutput('AnalyticsRoleArn', {})
  })
})
