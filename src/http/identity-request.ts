import { conditionValues, identityDecision } from './authorization.js';
import type { RequestContext } from './context.js';
import { denied, type Parameters, type QueryCall } from './query-api.js';
import type { IdentityDirectory } from '../iam/directory.js';
import {
  assertQuota,
  createTags,
  quotas,
  type AccessKeyRecord,
  type AccountIdentities,
  type GroupRecord,
  type PolicyRecord,
  type ProviderRecord,
  type RoleRecord,
  type TagOptions,
  type Tags,
  type UserRecord,
} from '../iam/identities.js';
import { parsePolicy, type PolicyKind } from '../iam/policy.js';
import type { Principal } from '../iam/principal.js';
import { S3Error } from '../protocol/errors.js';
import { xmlElement } from '../protocol/xml.js';

export type Kind = 'user' | 'group' | 'role' | 'policy';

export const namePatterns = { user: /^[\w+=,.@-]{1,64}$/u, group: /^[\w+=,.@-]{1,128}$/u, role: /^[\w+=,.@-]{1,64}$/u, policy: /^[\w+=,.@-]{1,128}$/u } as const;

export const nameParameters = { user: 'UserName', group: 'GroupName', role: 'RoleName', policy: 'PolicyName' } as const;

export const pathPattern = /^\/(?:[\u0021-\u007e]{0,509}\/)?$/u;

export const prefixPattern = /^\/[\u0021-\u007e]{0,511}$/u;

const policyArnPattern = /^arn:aws:iam::(?:aws|[\w-]{1,64}):policy\/[\u0021-\u007e]{1,1024}$/u;

const documentPattern = /^[\t\n\r\u0020-\u00ff]{1,131072}$/u;

const providerArnPattern = /^arn:aws:iam::[\w-]{1,64}:oidc-provider\/[\u0021-\u007e]{1,255}$/u;

export const clientPattern = /^[^\p{Cc}]{1,255}$/u;

/** Actions that tell policies the permissions boundary that they set, or that the user or role has, as iam:PermissionsBoundary. */
const boundaryActions = new Set([
  'CreateUser', 'CreateRole', 'PutUserPermissionsBoundary', 'PutRolePermissionsBoundary', 'DeleteUserPermissionsBoundary', 'DeleteRolePermissionsBoundary',
  'AttachUserPolicy', 'DetachUserPolicy', 'PutUserPolicy', 'DeleteUserPolicy', 'AttachRolePolicy', 'DetachRolePolicy', 'PutRolePolicy', 'DeleteRolePolicy',
].map((name) => 'iam:' + name));

/** How long policies may be, without white space. */
export const policySizes = { user: 2048, group: 5120, role: 10_240, policy: 6144, trust: 2048 } as const;

/** A call to this service, together with the account it is about. */
export class IdentityRequest {
  readonly context: RequestContext;
  readonly parameters: Parameters;
  readonly principal: Principal;

  constructor(private readonly action: string, call: QueryCall, readonly directory: IdentityDirectory, readonly identities: AccountIdentities) {
    this.context = call.context;
    this.parameters = call.parameters;
    this.principal = call.context.principal;
  }

  authorize(resource: string, action = this.action): void {
    const { context, principal } = this;
    const conditions: Record<string, string | string[] | undefined> = {
      'aws:resourceaccount': this.identities.id, 'iam:policyarn': this.parameters.text('PolicyArn', policyArnPattern),
    };
    if (boundaryActions.has(action)) conditions['iam:permissionsboundary'] = this.parameters.text('PermissionsBoundary', policyArnPattern) ?? this.identities.boundaryOf(resource);
    for (const [key, value] of Object.entries(this.identities.tagsOf(resource))) conditions['aws:resourcetag/' + key] = conditions['iam:resourcetag/' + key] = value;
    const requested = this.parameters.tags();
    for (const [key, value] of requested) conditions['aws:requesttag/' + key] = value;
    const keys = [...requested.map(([key]) => key), ...this.parameters.tagKeys('TagKeys')];
    if (keys.length) conditions['aws:tagkeys'] = keys;
    const condition = conditionValues(context, { conditions });
    if (identityDecision(principal, { principal, action, resource, condition }) !== 'allow') denied(principal, action, resource);
  }

  name(kind: Kind): string { return this.parameters.required(nameParameters[kind], namePatterns[kind]); }
  path(name = 'Path'): string { return this.parameters.text(name, pathPattern) ?? '/'; }

  user(): UserRecord { return this.identities.users.get(this.name('user')); }
  group(): GroupRecord { return this.identities.groups.get(this.name('group')); }
  role(): RoleRecord { return this.identities.roles.get(this.name('role')); }
  policyArn(): string { return this.parameters.required('PolicyArn', policyArnPattern); }
  /** A policy of this account, which can be changed. */
  policy(): PolicyRecord { return this.identities.findPolicy(this.policyArn()) ?? unknownPolicy(this.policyArn()); }

  /** The managed policy that a call sets as a permissions boundary, if any. */
  boundary(required: true): string;
  boundary(required?: false): string | undefined;
  boundary(required = false): string | undefined {
    const arn = required ? this.parameters.required('PermissionsBoundary', policyArnPattern) : this.parameters.text('PermissionsBoundary', policyArnPattern);
    if (arn !== undefined && this.identities.managedDocument(arn) === undefined) unknownPolicy(arn);
    return arn;
  }

  /** The name that a call is about, which is the caller's own if it names nobody. Undefined for the root of the account. */
  userName(): string | undefined {
    const { principal } = this;
    const name = this.parameters.text('UserName', namePatterns.user);
    if (name !== undefined || principal.type === 'root') return name;
    if (principal.type === 'user') return principal.name;
    throw new S3Error('InvalidArgument', 'Must specify userName when calling with non-User credentials');
  }

  /** The access keys that a call is about. */
  keys(): AccessKeyRecord[] {
    const name = this.userName();
    return name === undefined ? this.identities.keys : this.identities.users.get(name).keys;
  }

  /** The tags that a call sets. */
  tags(options?: TagOptions): Tags { return createTags(this.parameters.tags(), options); }

  providerArn(): string { return this.parameters.required('OpenIDConnectProviderArn', providerArnPattern); }
  provider(): ProviderRecord {
    const arn = this.providerArn();
    return this.identities.findProvider(arn) ?? (() => { throw new S3Error('NoSuchEntity', `OpenIDConnect Provider not found for arn ${arn}`); })();
  }

  /** The audiences or thumbprints of a provider that a call names. */
  providerList(name: 'ClientIDList' | 'ThumbprintList'): string[] {
    const [pattern, quota] = name === 'ClientIDList' ? [clientPattern, quotas.clients] : [/^[\da-fA-F]{40}$/u, quotas.thumbprints];
    const values = this.parameters.list(name, (item) => this.parameters.text(item, pattern));
    assertQuota(values.length, quota, name);
    return [...new Set(values)];
  }

  document(parameter: string, holder: keyof typeof policySizes, others: readonly string[] = []): string {
    const document = this.parameters.required(parameter, documentPattern);
    const kind: PolicyKind = holder === 'trust' ? 'trust' : 'identity';
    parsePolicy(document, { kind });
    const size = [document, ...others].reduce((total, text) => total + text.replace(/\s+/gu, '').length, 0);
    if (size > policySizes[holder]) throw new S3Error('LimitExceeded', `Maximum policy size of ${policySizes[holder]} bytes exceeded`);
    return document;
  }

  /** Users and roles from the configuration of the server have their names as well. */
  assertFree(kind: 'user' | 'role', name: string): void {
    if (this.directory.isConfigured(this.identities.id, kind, name)) {
      throw new S3Error('EntityAlreadyExists', `A ${kind} with name ${name} already exists in the configuration of the server.`);
    }
  }

  /** A part of a list, with what the answer says about the rest. */
  page<T>(items: readonly T[], keyOf: (item: T) => string): { readonly shown: T[]; readonly rest: string } {
    const limit = this.parameters.integer('MaxItems', 1, 1000, 100);
    const marker = this.parameters.text('Marker', /^[\w-]{1,4096}$/u);
    const after = marker === undefined ? undefined : Buffer.from(marker, 'base64url').toString();
    const sorted = items.map((item) => [keyOf(item), item] as const).filter(([key]) => after === undefined || key > after).sort(([a], [b]) => a < b ? -1 : 1);
    const shown = sorted.slice(0, limit);
    const more = sorted.length > limit;
    return {
      shown: shown.map(([, item]) => item),
      rest: xmlElement('IsTruncated', more) + (more ? xmlElement('Marker', Buffer.from(shown.at(-1)![0]).toString('base64url')) : ''),
    };
  }

  /** A part of the records under a path. Only policies can have the same name twice, with different ARNs. */
  records<T extends { readonly name: string; readonly path: string; readonly arn?: string }>(records: Iterable<T>): { readonly shown: T[]; readonly rest: string } {
    const prefix = this.parameters.text('PathPrefix', prefixPattern) ?? '/';
    return this.page([...records].filter(({ path }) => path.startsWith(prefix)), ({ name, arn = '' }) => `${name.toLowerCase()} ${arn}`);
  }
}

export function unknownPolicy(arn: string): never { throw new S3Error('NoSuchEntity', `Policy ${arn} does not exist or is not attachable.`); }
