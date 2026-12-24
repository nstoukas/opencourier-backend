import * as fs from 'fs'
import * as path from 'path'

describe('Complaint Value 5 Guard (AC-8 & Cross check 12)', () => {
  const rootSrc = path.resolve(__dirname, '../../')

  function findFiles(dir: string, filter: (filePath: string) => boolean): string[] {
    const results: string[] = []
    if (!fs.existsSync(dir)) return results

    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        results.push(...findFiles(fullPath, filter))
      } else if (entry.isFile() && filter(fullPath)) {
        results.push(fullPath)
      }
    }
    return results
  }

  describe('AC-8 / Cross check 12: No matcher, fairness, or pay folder imports ComplaintRepository', () => {
    // Check folders:
    // - src/domains/matching
    // - src/services/delivery-calculation
    // - src/services/quote-calculation
    // - src/domains/delivery-quote
    // - src/services/time-worked
    const foldersToCheck = [
      path.join(rootSrc, 'domains/matching'),
      path.join(rootSrc, 'services/delivery-calculation'),
      path.join(rootSrc, 'services/quote-calculation'),
      path.join(rootSrc, 'domains/delivery-quote'),
      path.join(rootSrc, 'services/time-worked'),
    ]

    const files = foldersToCheck.flatMap((dir) =>
      findFiles(dir, (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    )

    it('finds source files in matching, fairness and pay directories', () => {
      expect(files.length).toBeGreaterThan(0)
    })

    files.forEach((filePath) => {
      const relativePath = path.relative(rootSrc, filePath)
      it(`${relativePath} does not import ComplaintRepository or read complaint data`, () => {
        const content = fs.readFileSync(filePath, 'utf8')
        expect(content).not.toMatch(/complaint\.repository/i)
        expect(content).not.toMatch(/\bComplaintRepository\b/)
        expect(content).not.toMatch(/from\s+['"].*\/complaint/i)
      })
    })
  })

  describe('AC-8 / Cross check 12: CourierAdminDto has no complaint properties', () => {
    const courierAdminDtoPath = path.join(rootSrc, 'rest-api/courier/admin/dtos/courier.admin.dto.ts')

    it('ensures CourierAdminDto exists and contains no property matching /complaint/i', () => {
      expect(fs.existsSync(courierAdminDtoPath)).toBe(true)
      const content = fs.readFileSync(courierAdminDtoPath, 'utf8')

      // Check lines declaring properties: @ApiProperty, class fields
      const lines = content.split('\n')
      for (const line of lines) {
        // Exclude comments
        const trimmed = line.trim()
        if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
          continue
        }
        expect(trimmed).not.toMatch(/complaint/i)
      }
    })
  })

  describe('AC-8: ComplaintCourierPagingDto contains no total or count fields', () => {
    const complaintDtoPath = path.join(rootSrc, 'rest-api/complaint/dtos/complaint.dto.ts')

    it('ensures ComplaintCourierPagingDto exists and has no total or count properties', () => {
      expect(fs.existsSync(complaintDtoPath)).toBe(true)
      const content = fs.readFileSync(complaintDtoPath, 'utf8')

      // Extract ComplaintCourierPagingDto class slice
      const startIdx = content.indexOf('class ComplaintCourierPagingDto')
      expect(startIdx).toBeGreaterThanOrEqual(0)
      const endIdx = content.indexOf('class ', startIdx + 30)
      const classSlice = endIdx > -1 ? content.slice(startIdx, endIdx) : content.slice(startIdx)

      expect(classSlice).not.toMatch(/total/i)
      expect(classSlice).not.toMatch(/count/i)
      expect(classSlice).toMatch(/currentPage/)
      expect(classSlice).toMatch(/perPage/)
      expect(classSlice).toMatch(/prevPage/)
      expect(classSlice).toMatch(/nextPage/)
    })
  })

  describe('AC-8: No matcher inputs contain complaint fields', () => {
    const matcherFiles = findFiles(
      path.join(rootSrc, 'domains/matching'),
      (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts')
    )

    matcherFiles.forEach((filePath) => {
      const relativePath = path.relative(rootSrc, filePath)
      it(`${relativePath} declares no complaint field in its interfaces or score inputs`, () => {
        const content = fs.readFileSync(filePath, 'utf8')
        const lines = content.split('\n')
        for (const line of lines) {
          const trimmed = line.trim()
          if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
            continue
          }
          expect(trimmed).not.toMatch(/\bcomplaints?\b/i)
          expect(trimmed).not.toMatch(/complaintCount/i)
        }
      })
    })
  })

  describe('AC-8: No persistence queries group, count or aggregate Complaint by rider', () => {
    const persistenceFiles = findFiles(
      path.join(rootSrc, 'persistence'),
      (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts')
    )

    persistenceFiles.forEach((filePath) => {
      const relativePath = path.relative(rootSrc, filePath)
      it(`${relativePath} does not group or aggregate Complaint by aboutCourierId or filerCourierId across riders`, () => {
        const content = fs.readFileSync(filePath, 'utf8')

        // 1. complaint.groupBy
        expect(content).not.toMatch(/complaint\.groupBy\s*\(/)
        // 2. Raw SQL grouping complaints by courier
        expect(content).not.toMatch(/GROUP\s+BY\s+.*aboutCourierId/i)
        expect(content).not.toMatch(/GROUP\s+BY\s+.*filerCourierId/i)
      })
    })
  })

  // Spec 0075 (row 267), AC-8: a complaint's coded finding is never read by matching, pay or fairness and
  // never reaches a rider's admin record as a figure. Checked on 13 Dec 2026: neither pattern occurs in
  // these files today, so no exception is named.
  describe('Spec 0075 AC-8: the coded finding stays on the complaint', () => {
    const scannedFolders = [
      'domains/matching',
      'services/delivery-calculation',
      'services/quote-calculation',
      'domains/delivery-quote',
      'services/time-worked',
    ].map((dir) => path.join(rootSrc, dir))
    const scannedFiles = scannedFolders.flatMap((dir) =>
      findFiles(dir, (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    )

    it('scans the matcher, pay and fairness folders', () => {
      expect(scannedFiles.length).toBeGreaterThan(0)
    })

    scannedFiles.forEach((filePath) => {
      const relativePath = path.relative(rootSrc, filePath)
      it(`${relativePath} never names a finding`, () => {
        const content = fs.readFileSync(filePath, 'utf8')
        expect(content).not.toMatch(/\bfindings?\b/i)
      })
    })

    it('CourierAdminDto names no finding (no score, count or rating of a rider)', () => {
      const content = fs.readFileSync(path.join(rootSrc, 'rest-api/courier/admin/dtos/courier.admin.dto.ts'), 'utf8')
      expect(content).not.toMatch(/finding/i)
    })

    it('EnumComplaintFinding is used only by the complaint files and the generated client', () => {
      const users = findFiles(rootSrc, (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
        .filter((f) => /EnumComplaintFinding/.test(fs.readFileSync(f, 'utf8')))
        .map((f) => path.relative(rootSrc, f))
        .sort()
      expect(users).toEqual([
        'domains/complaint/complaint-rules.ts',
        // Row 388: the words printed for the finding on the person's own data copy. A table of words: it reads,
        // counts and compares nothing.
        'domains/privacy/data-copy-words.ts',
        'persistence/repositories/complaint.repository.ts',
        'rest-api/complaint/dtos/complaint.dto.ts',
        'rest-api/complaint/dtos/complaint.inputs.ts',
        'services/complaint/complaint.service.ts',
      ])
    })

    it('the schema puts the finding on Complaint only, and no complaint or finding field on Courier', () => {
      const schema = fs.readFileSync(path.resolve(rootSrc, '../prisma/schema.prisma'), 'utf8')
      const modelBody = (name: string) => {
        const match = schema.match(new RegExp(`\\nmodel ${name} \\{([\\s\\S]*?)\\n\\}`))
        expect(match).not.toBeNull()
        return match![1]!
      }
      const fieldsUsing = schema
        .split('\n')
        .filter((line) => /^\s+\w+\s+EnumComplaintFinding\??\s*$/.test(line))
        .map((line) => line.trim())
      expect(fieldsUsing).toEqual(['finding         EnumComplaintFinding?'])
      expect(modelBody('Complaint')).toMatch(/\n\s+finding\s+EnumComplaintFinding\?/)
      // Courier fields only (the relation lists to complaints are allowed; a score, count or finding is not).
      const courierFields = modelBody('Courier')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('//') && !line.startsWith('@@'))
      for (const line of courierFields) {
        expect(line).not.toMatch(/finding|upheld|complaintCount|complaintScore|rating/i)
      }
    })

    it('the patterns catch a finding where it must never be', () => {
      expect('  @ApiProperty({ type: Number }) upheldFindings: number').toMatch(/finding/i)
      expect('const findings = await complaints.byRider(courierId)').toMatch(/\bfindings?\b/i)
      expect('  finding: EnumComplaintFinding | null').toMatch(/\bfindings?\b/i)
    })
  })

  describe('Guard detection proof: ensures patterns catch violations', () => {
    it('catches prohibited import of complaint repository', () => {
      const violatingSnippet = "import { ComplaintRepository } from 'src/persistence/repositories/complaint.repository'"
      expect(violatingSnippet).toMatch(/complaint\.repository/i)
      expect(violatingSnippet).toMatch(/\bComplaintRepository\b/)
    })

    it('catches prohibited complaint property in CourierAdminDto', () => {
      const violatingDtoSnippet = '  @ApiProperty({ type: Number }) complaintCount: number'
      expect(violatingDtoSnippet).toMatch(/complaint/i)
    })

    it('catches prohibited complaint aggregation in persistence', () => {
      const violatingSql = 'SELECT "aboutCourierId", COUNT(*) FROM "Complaint" GROUP BY "aboutCourierId"'
      expect(violatingSql).toMatch(/GROUP\s+BY\s+.*aboutCourierId/i)
    })
  })
})
