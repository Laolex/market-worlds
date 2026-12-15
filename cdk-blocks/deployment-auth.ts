import { stubIdp, type DeploymentType } from 'aws-cdk-blocks';

const COGNITO_ISSUER = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_JS5cNgdMH';
const COGNITO_CLIENT_ID = '6jhpd9cq1diuheep4dq2vc9h3b';

export function authProviderForDeployment(deploymentType: DeploymentType) {
  if (deploymentType === 'local') {
    return stubIdp({
      users: [{ sub: 'dev-user', email: 'dev-user@example.com', name: 'Development User' }],
      label: 'Continue with Cognito',
    });
  }

  return {
    type: 'oidc' as const,
    issuer: COGNITO_ISSUER,
    clientId: COGNITO_CLIENT_ID,
    label: 'Continue with Cognito',
  };
}

export function usesLocalDevelopmentOwner(deploymentType: DeploymentType): boolean {
  return deploymentType === 'local';
}
