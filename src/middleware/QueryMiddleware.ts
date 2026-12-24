import { Request, Response, NextFunction } from 'express'
import { BadRequestException, Injectable, NestMiddleware } from '@nestjs/common'
import { ParsedQs } from 'qs'

// Row 354: what somebody typed in a search box. It stays text: read as JSON, "1e5" would be searched as 100000, "12.50"
// as 12.5, and "null" as no search at all. A new search field uses one of these two names.
const TYPED_TEXT = new Set(['search', 'q'])

@Injectable()
export class QueryMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction) {
    const { orderBy, ...filteredQuery } = req.query
    req.query = filteredQuery

    for (const key of Object.keys(filteredQuery)) {
      req.query = {
        ...req.query,
        [key]: TYPED_TEXT.has(key) ? this.typedText(key, filteredQuery[key]) : this.parseValue(filteredQuery[key]),
      }
    }

    if (typeof orderBy === 'string') {
      const orderByItems = this.tryParse(decodeURIComponent(orderBy).split('=')[1] ?? '')
      req.query = {
        ...req.query,
        orderBy: orderByItems,
      }
    }

    next()
  }

  // `?search[x]=1` arrives as an object, and would be searched as the words "[object Object]".
  private typedText(key: string, value: Request['query'][string]) {
    if (typeof value === 'object' && !Array.isArray(value)) throw new BadRequestException(`${key} must be text`)
    return value
  }

  private parseValue(value: Request['query'][string]): any {
    if (typeof value === 'string') {
      return this.tryParse(value)
    }

    if (typeof value === 'object') {
      if (Array.isArray(value)) {
        return value.map((item: string | ParsedQs) => this.parseValue(item))
      }
      // `?a[b]=1` arrives as an object: each value inside it is read in turn.
      return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, this.parseValue(inner)]))
    }

    return value
  }

  private tryParse(value: string): any {
    try {
      return JSON.parse(value)
    } catch (e) {
      return value
    }
  }
}
