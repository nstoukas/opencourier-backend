export type Exact<T> = T & Record<Exclude<keyof T, keyof T>, never>
