declare module 'oracledb' {
  export interface Connection {
    execute(sql: string, binds?: unknown[] | Record<string, unknown>, options?: { outFormat?: number }): Promise<{ rows?: unknown[] }>;
    close(): Promise<void>;
  }

  interface OracleDb {
    OUT_FORMAT_OBJECT: number;
    getConnection(options: { user: string; password: string; connectString: string }): Promise<Connection>;
  }

  const oracledb: OracleDb;
  export default oracledb;
}
