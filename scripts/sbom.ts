// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Software bill of materials (#146): the parts that ship with pwshCommander, as SPDX 2.3 (ISO/IEC 5962's
// format) and CycloneDX 1.6 (ECMA-424) JSON. Pure: scripts/notices.ts gathers the components (the same set as
// THIRD_PARTY_NOTICES.txt) and writes the files; tests/sbom.test.ts covers these builders.

export interface SbomComponent {
  /** Unique key, e.g. `npm:react@19.0.0` or `cargo:serde@1.0.0`; dependencies name these. */
  ref: string
  name: string
  version: string
  /** As the package states it; turned into an SPDX expression by `spdxExpression`. */
  license: string
  purl?: string
  /** Source repository URL, when known. */
  repository?: string
  type: 'library' | 'file'
  deps: string[]
}

export interface SbomInput {
  app: { name: string; version: string; license: string; supplier: string; url: string; repository: string }
  /** The app's direct dependencies (refs). */
  appDeps: string[]
  components: SbomComponent[]
}

export interface SbomOptions {
  /** ISO time; seconds precision. */
  timestamp: string
  /** Random UUID for the document's namespace and serial number. */
  uuid: string
}

const APP_REF = 'app'
const TOOL = 'pwshCommander scripts/notices.ts'

/**
 * A package's stated license as an SPDX license expression, or '' when it is none: old Cargo `A/B` means
 * `A OR B`; `UNKNOWN`, `SEE LICENSE IN …` and other free text are not expressions.
 */
export function spdxExpression(license: string): string {
  const s = license.trim().replace(/\s*\/\s*/g, ' OR ')
  if (!s || /^(unknown|unlicensed|none)$/i.test(s)) return ''
  // Ids and operators alternate (parentheses aside): `id (op id)*`.
  const tokens = s.replace(/[()]/g, ' ').split(/\s+/).filter(Boolean)
  const op = (t: string): boolean => /^(AND|OR|WITH)$/.test(t)
  const id = (t: string): boolean => !op(t) && /^(LicenseRef-)?[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(t)
  const ok = tokens.length % 2 === 1 && tokens.every((t, i) => (i % 2 ? op(t) : id(t)))
  return ok ? s : ''
}

/** `pkg:npm/…` with the scope's `@` encoded, as the purl spec asks. */
export function npmPurl(name: string, version: string): string {
  return `pkg:npm/${name.replace(/^@/, '%40')}@${encodeURIComponent(version)}`
}

export function cargoPurl(name: string, version: string): string {
  return `pkg:cargo/${name}@${encodeURIComponent(version)}`
}

/** Unique SPDX identifiers (`SPDXRef-[A-Za-z0-9.-]+`) by ref. */
function spdxIds(refs: string[]): Map<string, string> {
  const ids = new Map<string, string>()
  const used = new Set<string>()
  for (const ref of refs) {
    const base = `SPDXRef-${ref.replace(/[^A-Za-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '')}`
    let id = base
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`
    used.add(id)
    ids.set(ref, id)
  }
  return ids
}

export function spdxDocument(input: SbomInput, opts: SbomOptions): object {
  const { app } = input
  const ids = spdxIds([APP_REF, ...input.components.map((c) => c.ref)])
  const known = (ref: string): boolean => ids.has(ref)
  const appPkg = {
    name: app.name,
    SPDXID: ids.get(APP_REF)!,
    versionInfo: app.version,
    supplier: `Organization: ${app.supplier}`,
    downloadLocation: app.repository,
    homepage: app.url,
    filesAnalyzed: false,
    licenseConcluded: spdxExpression(app.license) || 'NOASSERTION',
    licenseDeclared: spdxExpression(app.license) || 'NOASSERTION',
    copyrightText: `Copyright ${app.supplier}`,
    primaryPackagePurpose: 'APPLICATION',
  }
  const packages = input.components.map((c) => ({
    name: c.name,
    SPDXID: ids.get(c.ref)!,
    versionInfo: c.version,
    supplier: 'NOASSERTION',
    downloadLocation: c.repository || 'NOASSERTION',
    filesAnalyzed: false,
    licenseConcluded: 'NOASSERTION',
    licenseDeclared: spdxExpression(c.license) || 'NOASSERTION',
    copyrightText: 'NOASSERTION',
    ...(c.purl ? { externalRefs: [{ referenceCategory: 'PACKAGE-MANAGER', referenceType: 'purl', referenceLocator: c.purl }] } : {}),
    primaryPackagePurpose: c.type === 'file' ? 'FILE' : 'LIBRARY',
  }))
  const relationships = [
    { spdxElementId: 'SPDXRef-DOCUMENT', relationshipType: 'DESCRIBES', relatedSpdxElement: ids.get(APP_REF)! },
    ...input.appDeps.filter(known).map((d) => ({ spdxElementId: ids.get(APP_REF)!, relationshipType: 'DEPENDS_ON', relatedSpdxElement: ids.get(d)! })),
    ...input.components.flatMap((c) =>
      c.deps.filter(known).map((d) => ({ spdxElementId: ids.get(c.ref)!, relationshipType: 'DEPENDS_ON', relatedSpdxElement: ids.get(d)! })),
    ),
  ]
  return {
    spdxVersion: 'SPDX-2.3',
    dataLicense: 'CC0-1.0',
    SPDXID: 'SPDXRef-DOCUMENT',
    name: `${app.name}-${app.version}`,
    documentNamespace: `${app.url.replace(/\/+$/, '')}/spdx/${app.name}-${app.version}-${opts.uuid}`,
    creationInfo: { created: opts.timestamp, creators: [`Organization: ${app.supplier}`, `Tool: ${TOOL}`] },
    packages: [appPkg, ...packages],
    relationships,
  }
}

function cdxLicenses(license: string): object[] | undefined {
  const expression = spdxExpression(license)
  return expression ? [{ expression }] : undefined
}

export function cycloneDxBom(input: SbomInput, opts: SbomOptions): object {
  const { app } = input
  const refs = new Set(input.components.map((c) => c.ref))
  const known = (ref: string): boolean => refs.has(ref)
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: `urn:uuid:${opts.uuid}`,
    version: 1,
    metadata: {
      timestamp: opts.timestamp,
      tools: { components: [{ type: 'application', name: TOOL }] },
      manufacturer: { name: app.supplier, url: [app.url] },
      component: {
        type: 'application',
        'bom-ref': APP_REF,
        name: app.name,
        version: app.version,
        supplier: { name: app.supplier, url: [app.url] },
        licenses: cdxLicenses(app.license),
        externalReferences: [
          { type: 'website', url: app.url },
          { type: 'vcs', url: app.repository },
        ],
      },
    },
    components: input.components.map((c) => {
      const scoped = /^(@[^/]+)\/(.+)$/.exec(c.name)
      return {
        type: c.type,
        'bom-ref': c.ref,
        ...(scoped ? { group: scoped[1], name: scoped[2] } : { name: c.name }),
        version: c.version,
        ...(c.purl ? { purl: c.purl } : {}),
        ...(cdxLicenses(c.license) ? { licenses: cdxLicenses(c.license) } : {}),
        ...(c.repository ? { externalReferences: [{ type: 'vcs', url: c.repository }] } : {}),
      }
    }),
    dependencies: [
      { ref: APP_REF, dependsOn: input.appDeps.filter(known) },
      ...input.components.map((c) => ({ ref: c.ref, dependsOn: c.deps.filter(known) })),
    ],
  }
}
