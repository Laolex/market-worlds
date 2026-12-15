import assert from 'node:assert/strict';
import test from 'node:test';
import { authProviderForDeployment, usesLocalDevelopmentOwner } from '../../cdk-blocks/deployment-auth.ts';

test('local development alone uses the stub identity and owner', () => {
  assert.equal(authProviderForDeployment('local').type, 'stub');
  assert.equal(usesLocalDevelopmentOwner('local'), true);
});

test('sandbox and production use Cognito and the configured owner', () => {
  for (const deploymentType of ['sandbox', 'production'] as const) {
    assert.equal(authProviderForDeployment(deploymentType).type, 'oidc');
    assert.equal(usesLocalDevelopmentOwner(deploymentType), false);
  }
});
