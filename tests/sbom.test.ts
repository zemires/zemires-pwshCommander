// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { cargoPurl, cycloneDxBom, npmPurl, spdxDocument, spdxExpression, type SbomInput } from '../scripts/sbom'

const opts = { timestamp: '2026-12-17T10:00:00Z', uuid: '00000000-0000-4000-8000-000000000000' }

const input: SbomInput = {
  app: {
    name: 'pwshCommander',
    version: '1.2.3',
    license: 'PolyForm-Noncommercial-1.0.0',
    supplier: 'zemires GmbH',
    url: 'https://zemires.io',
    repository: 'https://github.com/zemires/zemires-pwshCommander',
  },
  appDeps: ['npm:@xterm/xterm@5.5.0', 'cargo:serde@1.0.0', 'font'],
  components: [
    { ref: 'npm:@xterm/xterm@5.5.0', name: '@xterm/xterm', version: '5.5.0', license: 'MIT', purl: npmPurl('@xterm/xterm', '5.5.0'), type: 'library', deps: [] },
    {
      ref: 'cargo:serde@1.0.0',
      name: 'serde',
      version: '1.0.0',
      license: 'MIT/Apache-2.0',
      purl: cargoPurl('serde', '1.0.0'),
      repository: 'https://github.com/serde-rs/serde',
      type: 'library',
      deps: ['cargo:serde_derive@1.0.0', 'cargo:missing@0.1.0'],
    },
    { ref: 'cargo:serde_derive@1.0.0', name: 'serde_derive', version: '1.0.0', license: 'UNKNOWN', type: 'library', deps: [] },
    { ref: 'font', name: 'Stack Sans Text', version: 'unspecified', license: 'OFL-1.1', type: 'file', deps: [] },
  ],
}

describe('sbom', () => {
  it('turns stated licenses into SPDX expressions', () => {
    expect(spdxExpression('MIT')).toBe('MIT')
    expect(spdxExpression('MIT/Apache-2.0')).toBe('MIT OR Apache-2.0')
    expect(spdxExpression('(MIT OR Apache-2.0) AND Unicode-3.0')).toBe('(MIT OR Apache-2.0) AND Unicode-3.0')
    expect(spdxExpression('Apache-2.0 WITH LLVM-exception')).toBe('Apache-2.0 WITH LLVM-exception')
    expect(spdxExpression('UNKNOWN')).toBe('')
    expect(spdxExpression('SEE LICENSE IN LICENSE.md')).toBe('')
    expect(spdxExpression('')).toBe('')
  })

  it('builds package URLs', () => {
    expect(npmPurl('@xterm/xterm', '5.5.0')).toBe('pkg:npm/%40xterm/xterm@5.5.0')
    expect(npmPurl('react', '19.0.0')).toBe('pkg:npm/react@19.0.0')
    expect(cargoPurl('windows-sys', '0.59.0')).toBe('pkg:cargo/windows-sys@0.59.0')
  })

  it('writes an SPDX 2.3 document', () => {
    const doc = spdxDocument(input, opts) as {
      spdxVersion: string
      documentNamespace: string
      creationInfo: { created: string }
      packages: { SPDXID: string; name: string; licenseDeclared: string; externalRefs?: { referenceLocator: string }[]; primaryPackagePurpose: string }[]
      relationships: { spdxElementId: string; relationshipType: string; relatedSpdxElement: string }[]
    }
    expect(doc.spdxVersion).toBe('SPDX-2.3')
    expect(doc.documentNamespace).toBe(`https://zemires.io/spdx/pwshCommander-1.2.3-${opts.uuid}`)
    expect(doc.creationInfo.created).toBe(opts.timestamp)
    expect(doc.packages).toHaveLength(5)
    for (const p of doc.packages) expect(p.SPDXID).toMatch(/^SPDXRef-[A-Za-z0-9.-]+$/)
    expect(new Set(doc.packages.map((p) => p.SPDXID)).size).toBe(5)
    const [app, xterm, serde, derive, font] = doc.packages
    expect(app.primaryPackagePurpose).toBe('APPLICATION')
    expect(app.licenseDeclared).toBe('PolyForm-Noncommercial-1.0.0')
    expect(xterm.externalRefs?.[0].referenceLocator).toBe('pkg:npm/%40xterm/xterm@5.5.0')
    expect(serde.licenseDeclared).toBe('MIT OR Apache-2.0')
    expect(derive.licenseDeclared).toBe('NOASSERTION')
    expect(derive.externalRefs).toBeUndefined()
    expect(font.primaryPackagePurpose).toBe('FILE')
    const rel = doc.relationships.map((r) => `${r.spdxElementId} ${r.relationshipType} ${r.relatedSpdxElement}`)
    expect(rel).toContain(`SPDXRef-DOCUMENT DESCRIBES ${app.SPDXID}`)
    expect(rel).toContain(`${app.SPDXID} DEPENDS_ON ${xterm.SPDXID}`)
    expect(rel).toContain(`${serde.SPDXID} DEPENDS_ON ${derive.SPDXID}`)
    // A dependency outside the component list is left out.
    expect(rel).toHaveLength(5)
  })

  it('writes a CycloneDX 1.6 BOM', () => {
    const bom = cycloneDxBom(input, opts) as {
      specVersion: string
      serialNumber: string
      metadata: { timestamp: string; component: { name: string; version: string; licenses: { expression: string }[] } }
      components: { 'bom-ref': string; group?: string; name: string; purl?: string; licenses?: { expression: string }[]; type: string }[]
      dependencies: { ref: string; dependsOn: string[] }[]
    }
    expect(bom.specVersion).toBe('1.6')
    expect(bom.serialNumber).toBe(`urn:uuid:${opts.uuid}`)
    expect(bom.metadata.timestamp).toBe(opts.timestamp)
    expect(bom.metadata.component).toMatchObject({ name: 'pwshCommander', version: '1.2.3', licenses: [{ expression: 'PolyForm-Noncommercial-1.0.0' }] })
    const [xterm, serde, derive, font] = bom.components
    expect(xterm).toMatchObject({ group: '@xterm', name: 'xterm', purl: 'pkg:npm/%40xterm/xterm@5.5.0', licenses: [{ expression: 'MIT' }] })
    expect(serde.licenses).toEqual([{ expression: 'MIT OR Apache-2.0' }])
    expect(derive.licenses).toBeUndefined()
    expect(font.type).toBe('file')
    expect(bom.dependencies[0]).toEqual({ ref: 'app', dependsOn: ['npm:@xterm/xterm@5.5.0', 'cargo:serde@1.0.0', 'font'] })
    expect(bom.dependencies.find((d) => d.ref === 'cargo:serde@1.0.0')?.dependsOn).toEqual(['cargo:serde_derive@1.0.0'])
  })
})
