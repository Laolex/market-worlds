# Deploy to AWS

This branch uses [AWS CDK Blocks](https://docs.aws.amazon.com/blocks/) to deploy your app. The `cdk-blocks/` directory contains the infrastructure definition. Follow these steps to deploy it to your AWS account.

## 1. Prerequisites

Verify the following tools are installed:

- **Node.js** >= 22 (`node --version`)
- **AWS CLI** v2 (`aws --version`) — v2.22+ recommended for the simplest login flow
- **AWS CDK CLI** (`npx cdk --version`, or install globally: `npm install -g aws-cdk`)

If any are missing, install them before proceeding.

## 2. AWS Authentication

First, check whether the deployment profile is already authenticated:

```sh
aws sts get-caller-identity --profile aws-migrate
```

If this succeeds, confirm the returned account and identity with the user, then skip to setting the profile for this session below.

If the CLI reports `Unable to locate credentials` or that the `aws-migrate` profile could not be found, present both choices to the user:

- **Don't have an AWS account?** → [Sign up for AWS (new)](https://signin.aws.amazon.com/signup?request_type=builderId). Wait for the user to complete account creation, then sign in below.
- **Have one?** → Run `aws login --profile aws-migrate --region us-east-1` as shown below.

Missing local credentials do not mean the user lacks an AWS account. If existing credentials are expired or invalid, sign in again to the existing account; do not suggest creating another account. For other errors (such as access denied, connectivity, or endpoint failures), stop and diagnose the error rather than treating it as missing credentials.

### Sign in when needed

Accounts created through the new sign-up experience have their Region set in [AWS project settings](https://settings.aws.com/projects). If that Region isn't `us-east-1`, use it in place of `us-east-1` in the commands below.

```sh
aws login --profile aws-migrate --region us-east-1
```

This opens a browser window. Sign in using your AWS Management Console credentials and select the identity you want to use for deployment.

<details>
<summary>If <code>aws login</code> is not recognized</summary>

**Option A — SSO login (AWS CLI 2.0+):**

```sh
aws configure sso --profile aws-migrate
# When prompted: start URL = your org's SSO URL, region = us-east-1
aws sso login --profile aws-migrate
```

**Option B — IAM access keys (any version):**

```sh
aws configure --profile aws-migrate
```

Enter your Access Key ID, Secret Access Key, and region (`us-east-1`). Create keys in the [IAM console](https://console.aws.amazon.com/iam/home#/security_credentials) if needed.
</details>

After signing in, verify authentication again:

```sh
aws sts get-caller-identity --profile aws-migrate
```

Do not bootstrap or deploy until this succeeds and the user confirms the intended account and identity.

Then set the profile for this session:

```sh
export AWS_PROFILE=aws-migrate
```

### Check the account can deploy

Confirm the account's AWS Organization doesn't block the deployment Region:

```sh
aws cloudformation list-stacks --max-items 1 --query 'StackSummaries[0].StackName'
```

If this fails with `explicit deny in a service control policy`, the organization blocks this Region. More IAM permissions or an admin role cannot fix that. Ask the user for a Region their organization allows (or a different account), run `export AWS_REGION=<region>`, and repeat the check before continuing.

The app uses an Aurora database, which free plan accounts can't create. Check the account plan:

```sh
aws freetier get-account-plan-state --region us-east-1 --query accountPlanType --output text
```

If it prints `FREE`, ask the user to upgrade to a paid plan in the AWS Billing console before deploying; remaining free plan credits stay on the account. If it fails with `ResourceNotFoundException`, the account has no free plan; continue. If it fails for any other reason, continue too.

## 3. Bootstrap CDK (first-time only)

If this is your first CDK deployment to this account/region, install dependencies and bootstrap from the project root:

```sh
npm install
npx cdk bootstrap
```

If you see "Environment aws://ACCOUNT/REGION is already bootstrapped", skip this step.

## Temporary submission preview

For a short-lived demo URL, use the sandbox preview rather than the production
deployment. The preview uses the disposable sandbox preset and API Gateway
hosting; it creates a new database and does not copy existing PostgreSQL data.

After authenticating to the intended AWS account and bootstrapping CDK if
needed, run:

```sh
npm run sandbox:preview
```

The command prints the preview URL. Before sign-in works, add
`<preview URL>/cdk-blocks/auth/callback` to the Cognito app client's allowed
callback URLs and `<preview URL>/` to its allowed sign-out URLs. The preview
uses Cognito OIDC; the local `dev-user` identity is not deployed.

Set these SSM parameters as SecureString values in the preview's AWS Region:

- `/<preview-stack-name>-market-world-coingecko-api-key`
- `/<preview-stack-name>-market-world-bootstrap-owner-sub`

The stack name is the one printed by the sandbox deploy. Use the CoinGecko Pro
key for the first value and the intended owner's exact Cognito `sub` for the
second. Avoid putting either value directly in shell history. The owner is
bootstrapped only while the preview world is empty.

The preview's database is isolated from production and is removed with the
sandbox. AWS charges accrue while it is running. When the submission period is
over, destroy it with:

```sh
npm run sandbox:destroy
```

Do not run a plain `npm run sandbox` after creating the preview; that
backend-only sandbox deploy removes the hosted preview.

## 4. Production deploy

From the project root:

```sh
npm install
npm run deploy
```

This is the app's AWS CDK Blocks deploy: it regenerates the browser client from your backend, provisions the backend, uploads the built site to S3 + CloudFront, and writes the runtime config. If the `deploy` script is missing from `package.json`, run it directly:

```sh
node --input-type=module -e "import 'aws-cdk-blocks/run'" -- deploy
```

Do **not** run a bare `cdk deploy` or `aws s3 sync` — those skip the client-generation and config-write steps the deploy performs.

## 5. Set secrets

If the app declares `AppSetting({ secret: true })` blocks, the deploy creates each one as an SSM SecureString with a random placeholder value, tagged with the stack name. List them, then overwrite the ones you own:

```sh
# Find this stack's parameters (stack name is <stackId>-prod, from .blocks/config.json)
aws ssm describe-parameters \
  --parameter-filters Key=tag:aws-blocks-stack,Values=<stack-name> \
  --query 'Parameters[].Name'

aws ssm put-parameter --name <parameter-name> --type SecureString --value '<value>' --overwrite
```

Apps with no secrets can skip this.

## 6. After deploying

These need values or access only you have:

- Set the secret `coingecko-api-key`: CoinGecko developer dashboard → API keys (the Pro API key the app used as COINGECKO_API_KEY); store it in the deployed stack's SecureString parameter for the coingecko-api-key AppSetting. The pool list, observation sync, snapshots and hourly volume signal call the CoinGecko Pro API; until the real key replaces the random placeholder, market data fails with provider errors.
- Set the secret `bootstrap-owner-sub`: Amazon Cognito console → user pool us-east-1_JS5cNgdMH → Users → the intended owner's `sub` attribute (the value previously set as MW_BOOTSTRAP_OWNER_SUB); store it in the bootstrap-owner-sub AppSetting's SecureString parameter. The new database's world has no members, so nobody can write (investigations, snapshots, notes, attestations) until the configured owner signs in and is bootstrapped. Not needed if existing world_members rows are copied over.
- Update `Cognito app client callback and sign-out URLs`: Amazon Cognito console → user pool us-east-1_JS5cNgdMH → App clients → 6jhpd9cq1diuheep4dq2vc9h3b → Login pages / Managed login. Sign-in now returns to the backend's callback route; add `<deployed site URL>/cdk-blocks/auth/callback` as an allowed callback URL and `<deployed site URL>/` as an allowed sign-out URL, or Cognito rejects the redirect and no one can sign in.
- Copy `Existing Market Worlds PostgreSQL data` (optional): The current PostgreSQL database behind DATABASE_URL (worlds, users, world_members, observations, snapshots, branches, experiment_runs, investigations, hypotheses, evidence, y_updates, attestations) → the Aurora cluster's `app` schema. The deployed database starts empty apart from the solana-main world; existing memberships, investigations, attestations and shared notes are missing until copied.

## 7. Verify

The deploy prints the CloudFront URL when it completes. Open it in a browser — the app should load.

Allow 2-5 minutes for initial CloudFront propagation.

## Teardown (if needed)

To remove all deployed resources, run from the project root:

```sh
npx cdk destroy --all
```

Some resources are retained so their data isn't lost: the Aurora database. After the destroy, check the CloudFormation events for resources marked `DELETE_SKIPPED` and ask the user whether to delete them.

---

## Next Steps

### Set up cost monitoring

We recommend setting up a budget to avoid unexpected AWS charges. If you're using an AI coding assistant with the [AWS Agent Toolkit](https://github.com/aws/agent-toolkit-for-aws), ask it:

> "Help me set up an AWS budget for my deployed app"

The toolkit's **aws-billing-and-cost-management** skill will work with you to determine an appropriate budget amount and create alerts. Without the toolkit, see the [AWS Budgets documentation](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html).

### Harden the CloudFront distribution

Once the deployment completes and the CloudFront distribution exists, consider hardening it for defense in depth. It's public-facing, so it benefits from a WAF WebACL (SQL injection, XSS, bot traffic), a Response Headers Policy (HSTS, CSP, X-Frame-Options, X-Content-Type-Options), ACM certificates for a custom domain, and logging (WAF logs + CloudFront access logs) for monitoring and incident investigation.

If you're using an AI coding assistant, ask it:

> "Harden my CloudFront distribution: attach a WAF WebACL with logging, add a Response Headers Policy with security headers, set up ACM for a custom domain, and enable CloudFront access logs."

These are outside the cost estimate generated earlier and may incur extra charges — see [https://calculator.aws](https://calculator.aws) for pricing. Review and confirm each change before it's applied.

## Troubleshooting

### Authentication fails or credentials expired

Re-run the authentication step from section 2.

### CDK bootstrap error

- "Access Denied": your IAM identity needs CloudFormation, S3, and IAM permissions — use an admin role for first-time setup.
- "explicit deny in a service control policy": your AWS Organization blocks this action or Region; IAM changes won't help. See "Check the account can deploy" in section 2.
- "already bootstrapped": safe to skip.

### Deploy fails part-way

CDK rolls back automatically. Read the error from the CloudFormation events output, fix it, and re-run the deploy — it is idempotent.

### Permission errors during deploy

Your identity needs CloudFormation, IAM, and CloudFront, KMS, CloudWatch, S3, RDS, Lambda, Logs, StepFunctions, SecretsManager, DynamoDB, ApiGatewayV2, ApiGateway permissions. `AdministratorAccess` is the simplest path for a personal account.

### Deploy fails: "To use Aurora clusters with free plan accounts you need to set WithExpressConfiguration"

The account is on the AWS free plan, which can't create the app's Aurora database. Ask the user to upgrade to a paid plan in the AWS Billing console, then re-run the deploy.

### The first request after the app sits idle is slow or fails

The database pauses after about 5 minutes without queries, so its compute costs nothing while idle. The first request after a pause is slower, about 15–20 s, while it resumes, and the app retries it. A resume that takes longer than about 20 s, as one can after a pause of more than a day, can still fail a request once; retrying succeeds. A scheduled job that queries the database more often than every 5 minutes keeps it awake, so the idle saving doesn't apply.

### Sign-up fails: "SignUp is not permitted for this UserPool"

Make sure self-service sign-up is enabled on the Auth block in `cdk-blocks/index.ts` (`emailPassword: { selfSignUp: true }`, the default) and redeploy.

### Sign-up fails: "Username cannot be of email format"

The pool treats email as a secondary alias, not the sign-up username. Set `users: { signInWith: ['email'] }` on the Auth block in `cdk-blocks/index.ts` and redeploy. This property is immutable, so rename the block (e.g. `'auth'` → `'authV2'`) to force CloudFormation to replace the pool. Replacing the pool deletes every user registered in it, so do this only while it has no real users; otherwise ask the user first.

### CloudFront returns 403

- Wait 2-5 minutes for distribution propagation
- Re-run the deploy
- Check that `npm run build` produces output in the `dist/` directory
