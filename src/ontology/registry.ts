export interface PropertyDefinition {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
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

export interface LinkType {
  id: string;
  name: string;
  sourceTypeId: string;
  targetTypeId: string;
  cardinality: 'one-to-one' | 'one-to-many' | 'many-to-one' | 'many-to-many';
  description?: string;
}

export interface MetricDefinition {
  id: string;
  name: string;
  targetTypeId: string;
  computation: string; // e.g. "avg(latency)" or expression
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

export class OntologyRegistry {
  private objectTypes = new Map<string, ObjectType>();
  private linkTypes = new Map<string, LinkType>();
  private metricDefinitions = new Map<string, MetricDefinition>();
  private actionTypes = new Map<string, ActionType>();

  registerObjectType(type: ObjectType): void {
    if (this.objectTypes.has(type.id)) {
      throw new Error(`Object type ${type.id} already exists`);
    }
    if (!type.primaryKey) {
      type.primaryKey = 'id';
    }
    this.objectTypes.set(type.id, type);
  }

  getObjectType(id: string): ObjectType | undefined {
    return this.objectTypes.get(id);
  }

  listObjectTypes(): ObjectType[] {
    return Array.from(this.objectTypes.values());
  }

  registerLinkType(link: LinkType): void {
    if (this.linkTypes.has(link.id)) {
      throw new Error(`Link type ${link.id} already exists`);
    }
    if (!this.objectTypes.has(link.sourceTypeId) || !this.objectTypes.has(link.targetTypeId)) {
      throw new Error(`Source or target object type does not exist for link ${link.id}`);
    }
    this.linkTypes.set(link.id, link);
  }

  getLinkType(id: string): LinkType | undefined {
    return this.linkTypes.get(id);
  }

  listLinkTypes(): LinkType[] {
    return Array.from(this.linkTypes.values());
  }

  registerMetricDefinition(metric: MetricDefinition): void {
    if (this.metricDefinitions.has(metric.id)) {
      throw new Error(`Metric definition ${metric.id} already exists`);
    }
    if (!this.objectTypes.has(metric.targetTypeId)) {
      throw new Error(`Target object type does not exist for metric ${metric.id}`);
    }
    this.metricDefinitions.set(metric.id, metric);
  }

  getMetricDefinition(id: string): MetricDefinition | undefined {
    return this.metricDefinitions.get(id);
  }

  listMetricDefinitions(): MetricDefinition[] {
    return Array.from(this.metricDefinitions.values());
  }

  registerActionType(action: ActionType): void {
    if (this.actionTypes.has(action.id)) {
      throw new Error(`Action type ${action.id} already exists`);
    }
    if (!this.objectTypes.has(action.targetTypeId)) {
      throw new Error(`Target object type does not exist for action ${action.id}`);
    }
    this.actionTypes.set(action.id, action);
  }

  getActionType(id: string): ActionType | undefined {
    return this.actionTypes.get(id);
  }

  listActionTypes(): ActionType[] {
    return Array.from(this.actionTypes.values());
  }

  validateObject(typeId: string, data: Record<string, any>): { valid: boolean; errors: string[] } {
    const type = this.getObjectType(typeId);
    if (!type) {
      return { valid: false, errors: [`Unknown object type: ${typeId}`] };
    }
    const errors: string[] = [];
    for (const [propName, propDef] of Object.entries(type.properties)) {
      const val = data[propName];
      if (val === undefined || val === null) {
        if (propDef.required) {
          errors.push(`Missing required property: ${propName}`);
        }
      } else {
        const actualType = typeof val;
        if (propDef.type === 'array') {
          if (!Array.isArray(val)) {
            errors.push(`Property ${propName} must be an array`);
          }
        } else if (actualType !== propDef.type) {
          errors.push(`Property ${propName} expected type ${propDef.type}, got ${actualType}`);
        }
      }
    }
    return { valid: errors.length === 0, errors };
  }
}
