/**
 * Ontology registry: the governed schema of the semantic layer (Unity Catalog style).
 *
 * - Object Types: primary key, typed properties, schemaVersion, metadata/tags, deprecation.
 * - Link Types: typed and directional, with cardinality and source/target type constraints.
 * - Metric Definitions: named KPIs with one canonical computation each (compiled in metrics.ts).
 * - Action Types: declarative, bound to an Object Type, with typed parameters and named preconditions.
 *
 * Registration validates the schema itself (ids, property types, primary key, cardinality, endpoints).
 * Schema evolution is explicit: updateObjectType bumps the version and records it in the type's history;
 * breaking changes (removing a property or changing its type) are refused unless allowed on purpose.
 */

export type PropertyType = 'string' | 'number' | 'boolean' | 'object' | 'array';
export const PROPERTY_TYPES: readonly PropertyType[] = ['string', 'number', 'boolean', 'object', 'array'];

export interface PropertyDefinition {
  type: PropertyType;
  description?: string;
  required?: boolean;
}

export interface ObjectType {
  id: string;
  name: string;
  schemaVersion: number;
  primaryKey: string;
  properties: Record<string, PropertyDefinition>;
  metadata?: Record<string, any>;
  deprecated?: boolean;
}

export const CARDINALITIES = ['one-to-one', 'one-to-many', 'many-to-one', 'many-to-many'] as const;
export type Cardinality = (typeof CARDINALITIES)[number];

export interface LinkType {
  id: string;
  name: string;
  sourceTypeId: string;
  targetTypeId: string;
  cardinality: Cardinality;
  description?: string;
  deprecated?: boolean;
}

export interface MetricDefinition {
  id: string;
  name: string;
  targetTypeId: string;
  computation: string; // governed grammar, compiled in metrics.ts, e.g. "avg(latency_ms)"
  description?: string;
}

export interface ActionType {
  id: string;
  name: string;
  targetTypeId: string;
  parameters: Record<string, PropertyDefinition>;
  preconditions?: string[];
  description?: string;
}

/** One recorded schema change for an object or link type. */
export interface SchemaVersionRecord {
  schemaVersion: number;
  at: number;
  change: string;
}

export interface ObjectTypeUpdate {
  name?: string;
  properties?: Record<string, PropertyDefinition>;
  metadata?: Record<string, any>;
  /** Must be greater than the current version; defaults to current + 1. */
  schemaVersion?: number;
  change?: string;
}

export class OntologySchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OntologySchemaError";
  }
}

const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const PROP_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function checkId(kind: string, id: unknown): void {
  if (typeof id !== "string" || !ID_RE.test(id)) {
    throw new OntologySchemaError(`${kind} id must match ${ID_RE.source}: ${JSON.stringify(id)}`);
  }
}

function checkName(kind: string, id: string, name: unknown): void {
  if (typeof name !== "string" || !name.trim() || name.length > 120) {
    throw new OntologySchemaError(`${kind} ${id} needs a non-empty name (max 120 chars)`);
  }
}

function checkPropertyDefs(owner: string, props: unknown): asserts props is Record<string, PropertyDefinition> {
  if (!props || typeof props !== "object" || Array.isArray(props)) {
    throw new OntologySchemaError(`${owner} properties must be an object`);
  }
  for (const [name, def] of Object.entries(props as Record<string, unknown>)) {
    if (!PROP_RE.test(name)) throw new OntologySchemaError(`${owner} has an invalid property name: ${JSON.stringify(name)}`);
    if (!def || typeof def !== "object" || Array.isArray(def)) throw new OntologySchemaError(`${owner}.${name} must be a property definition`);
    const d = def as PropertyDefinition;
    if (!PROPERTY_TYPES.includes(d.type)) {
      throw new OntologySchemaError(`${owner}.${name} has an unknown type: ${JSON.stringify(d.type)}`);
    }
    if (d.description !== undefined && typeof d.description !== "string") {
      throw new OntologySchemaError(`${owner}.${name} description must be a string`);
    }
    if (d.required !== undefined && typeof d.required !== "boolean") {
      throw new OntologySchemaError(`${owner}.${name} required must be a boolean`);
    }
  }
}

function checkMetadata(owner: string, metadata: unknown): void {
  if (metadata === undefined) return;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new OntologySchemaError(`${owner} metadata must be an object`);
  }
  const tags = (metadata as Record<string, unknown>).tags;
  if (tags !== undefined && (!Array.isArray(tags) || tags.some((t) => typeof t !== "string"))) {
    throw new OntologySchemaError(`${owner} metadata.tags must be an array of strings`);
  }
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export class OntologyRegistry {
  private objectTypes = new Map<string, ObjectType>();
  private linkTypes = new Map<string, LinkType>();
  private metricDefinitions = new Map<string, MetricDefinition>();
  private actionTypes = new Map<string, ActionType>();
  private objectHistory = new Map<string, SchemaVersionRecord[]>();
  private linkHistory = new Map<string, SchemaVersionRecord[]>();
  now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private checkObjectTypeShape(type: ObjectType): void {
    checkId("Object type", type?.id);
    checkName("Object type", type.id, type.name);
    if (!Number.isInteger(type.schemaVersion) || type.schemaVersion < 1) {
      throw new OntologySchemaError(`Object type ${type.id} schemaVersion must be a positive integer`);
    }
    checkPropertyDefs(`Object type ${type.id}`, type.properties);
    const pk = type.primaryKey ?? "id";
    if (typeof pk !== "string" || !(pk in type.properties)) {
      throw new OntologySchemaError(`Object type ${type.id} primary key ${JSON.stringify(pk)} must be a declared property`);
    }
    const pkType = type.properties[pk].type;
    if (pkType !== "string" && pkType !== "number") {
      throw new OntologySchemaError(`Object type ${type.id} primary key ${pk} must be a string or number property`);
    }
    checkMetadata(`Object type ${type.id}`, type.metadata);
  }

  registerObjectType(type: ObjectType): void {
    if (this.objectTypes.has(type?.id)) {
      throw new OntologySchemaError(`Object type ${type.id} already exists`);
    }
    const stored = clone(type);
    if (!stored.primaryKey) stored.primaryKey = "id";
    this.checkObjectTypeShape(stored);
    this.objectTypes.set(stored.id, stored);
    this.objectHistory.set(stored.id, [{ schemaVersion: stored.schemaVersion, at: this.now(), change: "registered" }]);
  }

  getObjectType(id: string): ObjectType | undefined {
    const t = this.objectTypes.get(id);
    return t ? clone(t) : undefined;
  }

  listObjectTypes(): ObjectType[] {
    return Array.from(this.objectTypes.values()).map(clone);
  }

  /** Recorded schema-version history of an object type (oldest first). */
  getObjectTypeHistory(id: string): SchemaVersionRecord[] {
    return (this.objectHistory.get(id) ?? []).map((r) => ({ ...r }));
  }

  /**
   * Evolve an object type. The schema version must increase (default: current + 1) and the change is
   * recorded in the type's history. Removing a property or changing its type is refused unless
   * opts.allowBreaking is set. The primary key cannot be removed or retyped, ever.
   */
  updateObjectType(id: string, update: ObjectTypeUpdate, opts: { allowBreaking?: boolean } = {}): ObjectType {
    const current = this.objectTypes.get(id);
    if (!current) throw new OntologySchemaError(`Object type ${id} does not exist`);
    const next = clone(current);
    const breaking: string[] = [];

    if (update.name !== undefined) next.name = update.name;
    if (update.metadata !== undefined) next.metadata = update.metadata;
    if (update.properties !== undefined) {
      const props = update.properties;
      if (!props || typeof props !== "object" || Array.isArray(props)) {
        throw new OntologySchemaError(`Object type ${id} properties must be an object`);
      }
      const pkDef = props[current.primaryKey];
      if (pkDef && pkDef.type !== current.properties[current.primaryKey].type) {
        throw new OntologySchemaError(`Primary key ${current.primaryKey} of ${id} cannot change type`);
      }
      for (const [name, oldDef] of Object.entries(current.properties)) {
        const newDef = props[name];
        if (!newDef) breaking.push(`property ${name} removed`);
        else if (newDef.type !== oldDef.type) breaking.push(`property ${name} type changed ${oldDef.type} -> ${newDef.type}`);
      }
      if (breaking.length && !opts.allowBreaking) {
        throw new OntologySchemaError(`Breaking schema change for ${id}: ${breaking.join("; ")}`);
      }
      next.properties = props;
    }
    const version = update.schemaVersion ?? current.schemaVersion + 1;
    if (!Number.isInteger(version) || version <= current.schemaVersion) {
      throw new OntologySchemaError(`Object type ${id} schemaVersion must increase (current ${current.schemaVersion}, got ${version})`);
    }
    next.schemaVersion = version;
    this.checkObjectTypeShape(next);
    this.objectTypes.set(id, next);
    this.objectHistory.get(id)!.push({ schemaVersion: version, at: this.now(), change: update.change ?? "schema update" });
    return clone(next);
  }

  /** Mark an object type deprecated (writes are refused) or restore it. Recorded in the history. */
  deprecateObjectType(id: string, deprecated = true, change = "deprecated"): ObjectType {
    const current = this.objectTypes.get(id);
    if (!current) throw new OntologySchemaError(`Object type ${id} does not exist`);
    const next = clone(current);
    if (deprecated) next.deprecated = true;
    else delete next.deprecated;
    this.objectTypes.set(id, next);
    this.objectHistory.get(id)!.push({ schemaVersion: next.schemaVersion, at: this.now(), change });
    return clone(next);
  }

  registerLinkType(link: LinkType): void {
    if (this.linkTypes.has(link?.id)) {
      throw new OntologySchemaError(`Link type ${link.id} already exists`);
    }
    checkId("Link type", link?.id);
    checkName("Link type", link.id, link.name);
    if (!this.objectTypes.has(link.sourceTypeId) || !this.objectTypes.has(link.targetTypeId)) {
      throw new OntologySchemaError(`Source or target object type does not exist for link ${link.id}`);
    }
    if (!(CARDINALITIES as readonly string[]).includes(link.cardinality)) {
      throw new OntologySchemaError(`Link type ${link.id} has an unknown cardinality: ${JSON.stringify(link.cardinality)}`);
    }
    if (link.description !== undefined && typeof link.description !== "string") {
      throw new OntologySchemaError(`Link type ${link.id} description must be a string`);
    }
    const stored = clone(link);
    this.linkTypes.set(stored.id, stored);
    this.linkHistory.set(stored.id, [{ schemaVersion: 1, at: this.now(), change: "registered" }]);
  }

  getLinkType(id: string): LinkType | undefined {
    const l = this.linkTypes.get(id);
    return l ? clone(l) : undefined;
  }

  listLinkTypes(): LinkType[] {
    return Array.from(this.linkTypes.values()).map(clone);
  }

  getLinkTypeHistory(id: string): SchemaVersionRecord[] {
    return (this.linkHistory.get(id) ?? []).map((r) => ({ ...r }));
  }

  deprecateLinkType(id: string, deprecated = true, change = "deprecated"): LinkType {
    const current = this.linkTypes.get(id);
    if (!current) throw new OntologySchemaError(`Link type ${id} does not exist`);
    const next = clone(current);
    if (deprecated) next.deprecated = true;
    else delete next.deprecated;
    this.linkTypes.set(id, next);
    this.linkHistory.get(id)!.push({ schemaVersion: 1, at: this.now(), change });
    return clone(next);
  }

  registerMetricDefinition(metric: MetricDefinition): void {
    if (this.metricDefinitions.has(metric?.id)) {
      throw new OntologySchemaError(`Metric definition ${metric.id} already exists`);
    }
    checkId("Metric", metric?.id);
    checkName("Metric", metric.id, metric.name);
    if (!this.objectTypes.has(metric.targetTypeId)) {
      throw new OntologySchemaError(`Target object type does not exist for metric ${metric.id}`);
    }
    if (typeof metric.computation !== "string" || !metric.computation.trim()) {
      throw new OntologySchemaError(`Metric ${metric.id} needs a computation`);
    }
    if (metric.description !== undefined && typeof metric.description !== "string") {
      throw new OntologySchemaError(`Metric ${metric.id} description must be a string`);
    }
    this.metricDefinitions.set(metric.id, clone(metric));
  }

  getMetricDefinition(id: string): MetricDefinition | undefined {
    const m = this.metricDefinitions.get(id);
    return m ? clone(m) : undefined;
  }

  listMetricDefinitions(): MetricDefinition[] {
    return Array.from(this.metricDefinitions.values()).map(clone);
  }

  registerActionType(action: ActionType): void {
    if (this.actionTypes.has(action?.id)) {
      throw new OntologySchemaError(`Action type ${action.id} already exists`);
    }
    checkId("Action", action?.id);
    checkName("Action", action.id, action.name);
    if (!this.objectTypes.has(action.targetTypeId)) {
      throw new OntologySchemaError(`Target object type does not exist for action ${action.id}`);
    }
    checkPropertyDefs(`Action ${action.id} parameters`, action.parameters ?? {});
    if (action.preconditions !== undefined && (!Array.isArray(action.preconditions) || action.preconditions.some((p) => typeof p !== "string" || !p))) {
      throw new OntologySchemaError(`Action ${action.id} preconditions must be an array of names`);
    }
    if (action.description !== undefined && typeof action.description !== "string") {
      throw new OntologySchemaError(`Action ${action.id} description must be a string`);
    }
    this.actionTypes.set(action.id, clone({ ...action, parameters: action.parameters ?? {} }));
  }

  getActionType(id: string): ActionType | undefined {
    const a = this.actionTypes.get(id);
    return a ? clone(a) : undefined;
  }

  listActionTypes(): ActionType[] {
    return Array.from(this.actionTypes.values()).map(clone);
  }

  /**
   * Validate an object payload against its type. Checks required properties, declared types,
   * unknown properties and that a deprecated type refuses validation.
   */
  validateObject(typeId: string, data: Record<string, any>): { valid: boolean; errors: string[] } {
    const type = this.getObjectType(typeId);
    if (!type) {
      return { valid: false, errors: [`Unknown object type: ${typeId}`] };
    }
    const errors: string[] = [];
    if (type.deprecated) errors.push(`Object type ${typeId} is deprecated`);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { valid: false, errors: [...errors, "Object data must be an object"] };
    }
    for (const key of Object.keys(data)) {
      if (key !== type.primaryKey && !(key in type.properties)) errors.push(`Unknown property: ${key}`);
    }
    for (const [propName, propDef] of Object.entries(type.properties)) {
      const val = data[propName];
      if (val === undefined || val === null) {
        if (propDef.required || propName === type.primaryKey) {
          errors.push(`Missing required property: ${propName}`);
        }
        continue;
      }
      if (propDef.type === "array") {
        if (!Array.isArray(val)) errors.push(`Property ${propName} must be an array`);
      } else if (propDef.type === "object") {
        if (typeof val !== "object" || Array.isArray(val)) errors.push(`Property ${propName} must be an object`);
      } else if (typeof val !== propDef.type) {
        errors.push(`Property ${propName} expected type ${propDef.type}, got ${typeof val}`);
      } else if (propDef.type === "number" && !Number.isFinite(val)) {
        errors.push(`Property ${propName} must be a finite number`);
      } else if (propDef.type === "string" && (val as string).length > 4096) {
        errors.push(`Property ${propName} exceeds 4096 characters`);
      }
    }
    return { valid: errors.length === 0, errors };
  }
}
