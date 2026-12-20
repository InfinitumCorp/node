import { test } from 'node:test';
import assert from 'node:assert';
import { OntologyRegistry } from '../src/ontology/registry.ts';

test('OntologyRegistry object types and property validation', () => {
  const registry = new OntologyRegistry();
  const nodeType = {
    id: 'Node',
    name: 'Node',
    schemaVersion: 1,
    primaryKey: 'id',
    properties: { 
      id: { type: 'string' as const, required: true }, 
      address: { type: 'string' as const, required: true },
      port: { type: 'number' as const }
    },
    metadata: { tier: 'edge' }
  };
  
  registry.registerObjectType(nodeType);
  assert.deepStrictEqual(registry.getObjectType('Node'), nodeType);
  
  assert.throws(() => {
    registry.registerObjectType(nodeType);
  }, /already exists/);

  const valValid = registry.validateObject('Node', { id: 'n1', address: '127.0.0.1', port: 8080 });
  assert.strictEqual(valValid.valid, true);
  assert.strictEqual(valValid.errors.length, 0);

  const valInvalid = registry.validateObject('Node', { id: 'n1', port: '8080' });
  assert.strictEqual(valInvalid.valid, false);
  assert.ok(valInvalid.errors.some(e => e.includes('Missing required property: address')));
  assert.ok(valInvalid.errors.some(e => e.includes('Property port expected type number')));
});

test('OntologyRegistry link types and cardinality', () => {
  const registry = new OntologyRegistry();
  registry.registerObjectType({ id: 'Node', name: 'Node', schemaVersion: 1, primaryKey: 'id', properties: { id: { type: 'string' as const } } });
  registry.registerObjectType({ id: 'Service', name: 'Service', schemaVersion: 1, primaryKey: 'id', properties: { id: { type: 'string' as const } } });

  const link = {
    id: 'Node-hosts-Service',
    name: 'Hosts Service',
    sourceTypeId: 'Node',
    targetTypeId: 'Service',
    cardinality: 'one-to-many' as const
  };

  registry.registerLinkType(link);
  assert.deepStrictEqual(registry.getLinkType('Node-hosts-Service'), link);

  assert.throws(() => {
    registry.registerLinkType({
      id: 'BadLink',
      name: 'Bad',
      sourceTypeId: 'Node',
      targetTypeId: 'Unknown',
      cardinality: 'one-to-one'
    });
  }, /Source or target object type does not exist/);
});

test('OntologyRegistry metrics and actions', () => {
  const registry = new OntologyRegistry();
  registry.registerObjectType({ id: 'Node', name: 'Node', schemaVersion: 1, primaryKey: 'id', properties: { id: { type: 'string' as const } } });

  const metric = {
    id: 'node_uptime',
    name: 'Node Uptime',
    targetTypeId: 'Node',
    computation: 'avg(uptime_seconds)'
  };
  registry.registerMetricDefinition(metric);
  assert.deepStrictEqual(registry.getMetricDefinition('node_uptime'), metric);

  const action = {
    id: 'restart_service',
    name: 'Restart Service',
    targetTypeId: 'Node',
    parameters: { serviceName: { type: 'string' as const, required: true } }
  };
  registry.registerActionType(action);
  assert.deepStrictEqual(registry.getActionType('restart_service'), action);
});
