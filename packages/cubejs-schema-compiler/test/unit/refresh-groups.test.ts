import { PostgresQuery } from '../../src/adapter/PostgresQuery';
import { prepareCompiler, prepareYamlCompiler } from './PrepareCompiler';
import { ErrorReporter } from '../../src/compiler/ErrorReporter';

const ordersYaml = (preAggregationRefreshGroup: string) => `
cubes:
  - name: orders
    sql_table: orders
    refresh_groups:
      - name: etl
        watermark:
          sql: SELECT MAX(loaded_at) FROM etl_runs
    measures:
      - name: count
        type: count
    dimensions:
      - name: created_at
        sql: created_at
        type: time
    pre_aggregations:
      - name: daily
        measures:
          - count
        time_dimension: created_at
        granularity: day
        refresh_group: ${preAggregationRefreshGroup}
`;

describe('Refresh groups', () => {
  it.each(['etl', 'orders.etl'])('describes the group of a pre-aggregation that names it as %s', async refreshGroup => {
    const compilers = prepareYamlCompiler(ordersYaml(refreshGroup));
    await compilers.compiler.compile();

    const query = compilers.createQuery(PostgresQuery, {
      measures: ['orders.count'],
      timeDimensions: [{ dimension: 'orders.created_at', granularity: 'day' }],
      timezone: 'UTC',
    });
    const [description] = query.preAggregations!.preAggregationsDescription();

    const groupKeyQuery = ['SELECT MAX(loaded_at) FROM etl_runs', [], { external: false, renewalThreshold: 10 }];
    expect(description.refreshGroup).toEqual({ id: 'orders.etl', invalidateKeyQueries: [groupKeyQuery], version: expect.any(String) });
    // Its SQL doesn't read the watermark, so a new one doesn't rebuild it: its own refresh keys decide
    expect(description.invalidateKeyQueries).not.toContainEqual(groupKeyQuery);
    expect(description.watermarks).toBeUndefined();
  });

  it.each([
    ['inherits', '', 'SELECT MAX(loaded_at) FROM etl_runs'],
    ['overrides', `
      - name: etl
        watermark:
          sql: SELECT MAX(loaded_at) FROM eu_etl_runs`, 'SELECT MAX(loaded_at) FROM eu_etl_runs'],
  ])('puts an inherited pre-aggregation in a group of the cube that %s the group', async (_, etlGroup, groupKeySql) => {
    const compilers = prepareYamlCompiler(`${ordersYaml('etl')}
  - name: orders_eu
    extends: orders
    refresh_groups:
      - name: eu_etl
        watermark:
          sql: SELECT MAX(loaded_at) FROM eu_etl_runs${etlGroup}
`);
    await compilers.compiler.compile();

    const query = compilers.createQuery(PostgresQuery, {
      measures: ['orders_eu.count'],
      timeDimensions: [{ dimension: 'orders_eu.created_at', granularity: 'day' }],
      timezone: 'UTC',
    });
    const [description] = query.preAggregations!.preAggregationsDescription();

    expect(description.refreshGroup.id).toEqual('orders_eu.etl');
    expect(description.refreshGroup.invalidateKeyQueries[0][0]).toEqual(groupKeySql);
  });

  it('rejects a streaming pre-aggregation', async () => {
    // As KsqlQuery does: its partitions are real time
    class StreamingQuery extends PostgresQuery {
      public partitionInvalidateKeyQueries() {
        return [];
      }
    }

    const compilers = prepareYamlCompiler(ordersYaml('etl'));
    await compilers.compiler.compile();
    const query = compilers.createQuery(StreamingQuery, {
      measures: ['orders.count'],
      timeDimensions: [{ dimension: 'orders.created_at', granularity: 'day' }],
      timezone: 'UTC',
    });

    expect(() => query.preAggregations!.preAggregationsDescription())
      .toThrow("Streaming pre-aggregation 'orders.daily' can't be in refresh group 'orders.etl'");
  });

  it('renders the cadence of a watermark', async () => {
    const compilers = prepareYamlCompiler(ordersYaml('etl').replace(
      '          sql: SELECT MAX(loaded_at) FROM etl_runs',
      '          sql: SELECT MAX(loaded_at) FROM etl_runs\n          every: 1 hour',
    ));
    await compilers.compiler.compile();

    const query = compilers.createQuery(PostgresQuery, {
      measures: ['orders.count'],
      timeDimensions: [{ dimension: 'orders.created_at', granularity: 'day' }],
      timezone: 'UTC',
    });
    const [description] = query.preAggregations!.preAggregationsDescription();

    expect(description.refreshGroup.invalidateKeyQueries).toEqual([
      ['SELECT MAX(loaded_at) FROM etl_runs', [], { external: false, renewalThreshold: 3600 }],
    ]);
  });

  describe('WATERMARK', () => {
    const watermarkYaml = `
cubes:
  - name: orders
    sql: SELECT * FROM orders FOR TIMESTAMP AS OF {WATERMARK}
    refresh_group: etl
    refresh_groups:
      - name: etl
        watermark:
          sql: SELECT MAX(loaded_at) FROM etl_runs
    measures:
      - name: count
        type: count
    dimensions:
      - name: created_at
        sql: created_at
        type: time
    pre_aggregations:
      - name: daily
        measures:
          - count
        time_dimension: created_at
        granularity: day
        refresh_key:
          sql: SELECT MAX(updated_at) FROM orders WHERE updated_at <= {WATERMARK}
`;
    const groupKeyQuery = ['SELECT MAX(loaded_at) FROM etl_runs', [], { external: false, renewalThreshold: 10 }];

    it('renders as the param of the cube\'s group in a query', async () => {
      const compilers = prepareYamlCompiler(watermarkYaml);
      await compilers.compiler.compile();

      // Not served by the rollup
      const query = compilers.createQuery(PostgresQuery, { measures: ['orders.count'], dimensions: ['orders.created_at'], timezone: 'UTC' });
      const [sql, params] = query.buildSqlAndParams();

      expect(sql).toMatch(/FOR TIMESTAMP AS OF \$1/);
      expect(params).toEqual(['__cube_watermark__:orders.etl']);
      expect(query.watermarkQueries(params)).toEqual({ 'orders.etl': groupKeyQuery });
    });

    it('versions the group by its pre-aggregations\' SQL and its watermark, the same for a query reading WATERMARK', async () => {
      const versions = async (yaml: string) => {
        const compilers = prepareYamlCompiler(yaml);
        await compilers.compiler.compile();
        const served = compilers.createQuery(PostgresQuery, {
          measures: ['orders.count'],
          timeDimensions: [{ dimension: 'orders.created_at', granularity: 'day' }],
          timezone: 'UTC',
        });
        const [description] = served.preAggregations!.preAggregationsDescription();
        // Not served by the rollup: reads the watermark of the snapshot the rollup is served from
        const unserved = compilers.createQuery(PostgresQuery, { measures: ['orders.count'], dimensions: ['orders.created_at'], timezone: 'UTC' });
        const { refreshGroupVersions } = unserved.watermarkScope(['orders.etl']);
        expect(refreshGroupVersions).toEqual({ 'orders.etl': description.refreshGroup.version });
        return description.refreshGroup.version;
      };

      const version = await versions(watermarkYaml);
      // Another cube leaves the group's snapshots as they are
      expect(await versions(`${watermarkYaml}
  - name: customers
    sql_table: customers
    measures:
      - name: count
        type: count
`)).toEqual(version);
      // A new SQL of a pre-aggregation of the group, or of its watermark, starts it anew
      expect(await versions(watermarkYaml.replace('FOR TIMESTAMP AS OF', 'FOR SYSTEM_TIME AS OF'))).not.toEqual(version);
      expect(await versions(watermarkYaml.replace('FROM etl_runs', 'FROM etl_loads'))).not.toEqual(version);
    });

    it('versions the group per tenant whose security context renders its SQL, in any order', async () => {
      const compilers = prepareCompiler({
        fileName: 'main.js',
        content: `
          cube('orders', {
            sql: \`SELECT * FROM orders WHERE tenant_id = \${SECURITY_CONTEXT.tenantId}\`,
            refreshGroup: 'etl',
            refreshGroups: [{ name: 'etl', watermark: { sql: 'SELECT MAX(loaded_at) FROM etl_runs' } }],
            measures: { count: { type: 'count' } },
            dimensions: { createdAt: { sql: 'created_at', type: 'time' } },
            preAggregations: {
              daily: { measures: [CUBE.count], timeDimension: CUBE.createdAt, granularity: 'day' },
            },
          });
        `,
      });
      await compilers.compiler.compile();
      // A refresh worker's query for the rollup, and an API query that reads WATERMARK of no table
      const versionOf = (tenantId: string, served: boolean) => {
        const options = { contextSymbols: { securityContext: { tenantId } }, timezone: 'UTC' };
        if (served) {
          const query = compilers.createQuery(PostgresQuery, {
            ...options, measures: ['orders.count'], timeDimensions: [{ dimension: 'orders.createdAt', granularity: 'day' }],
          });
          return query.preAggregations!.preAggregationsDescription()[0].refreshGroup.version;
        }
        return compilers.createQuery(PostgresQuery, { ...options, measures: ['orders.count'] })
          .refreshGroupVersion('orders.etl');
      };

      // The worker gets to tenant b first, the API to tenant a
      const b = versionOf('b', true);
      const a = versionOf('a', false);
      expect(a).not.toEqual(b);
      expect(versionOf('a', true)).toEqual(a);
      expect(versionOf('b', false)).toEqual(b);
      // Each new security context adds an entry, so they are kept in a bounded cache
      const versionCache = compilers.compiler.compilerCache.getRefreshGroupVersionCacheInstance();
      expect([...versionCache.values()]).toEqual(expect.arrayContaining([a, b]));
      expect(versionCache.max).toBeGreaterThan(0);
    });

    it('versions the group once for all security contexts if no SQL of the model reads one', async () => {
      const compilers = prepareCompiler({
        fileName: 'main.js',
        content: `
          cube('orders', {
            sql: 'SELECT * FROM orders',
            refreshGroup: 'etl',
            refreshGroups: [{ name: 'etl', watermark: { sql: 'SELECT MAX(loaded_at) FROM etl_runs' } }],
            measures: { count: { type: 'count' } },
            dimensions: {
              tenantId: { sql: 'tenant_id', type: 'string' },
              createdAt: { sql: 'created_at', type: 'time' },
            },
            preAggregations: {
              daily: { measures: [CUBE.count], timeDimension: CUBE.createdAt, granularity: 'day' },
            },
            accessPolicy: [{
              group: '*',
              rowLevel: { filters: [{ member: 'tenantId', operator: 'equals', values: [securityContext.tenantId] }] },
            }],
          });
        `,
      });
      await compilers.compiler.compile();
      // Tokens of one tenant differ in when they were issued
      const versions = [1, 2].map(iat => compilers.createQuery(PostgresQuery, {
        contextSymbols: { securityContext: { tenantId: 'a', iat } }, timezone: 'UTC', measures: ['orders.count'],
      }).refreshGroupVersion('orders.etl'));

      expect(versions[1]).toEqual(versions[0]);
      expect(compilers.compiler.compilerCache.getRefreshGroupVersionCacheInstance().size).toEqual(1);
    });

    it('renders in the SQL and refresh keys of a pre-aggregation, which is in the cube\'s group', async () => {
      const compilers = prepareYamlCompiler(watermarkYaml);
      await compilers.compiler.compile();

      const query = compilers.createQuery(PostgresQuery, {
        measures: ['orders.count'],
        timeDimensions: [{ dimension: 'orders.created_at', granularity: 'day' }],
        timezone: 'UTC',
      });
      const [description] = query.preAggregations!.preAggregationsDescription();

      expect(description.refreshGroup).toEqual({ id: 'orders.etl', invalidateKeyQueries: [groupKeyQuery], version: expect.any(String) });
      expect(description.loadSql[1]).toContain('__cube_watermark__:orders.etl');
      expect(description.invalidateKeyQueries[0]).toEqual([
        'SELECT MAX(updated_at) FROM orders WHERE updated_at <= $1',
        ['__cube_watermark__:orders.etl'],
        { external: false, renewalThreshold: 10 },
      ]);
      expect(description.watermarks).toEqual({ 'orders.etl': groupKeyQuery });
      // Its SQL reads the watermark, so a new one rebuilds it
      expect(description.invalidateKeyQueries[description.invalidateKeyQueries.length - 1]).toEqual(groupKeyQuery);
    });

    it('rebuilds a pre-aggregation whose refresh key alone reads WATERMARK when that key\'s value changes', async () => {
      const compilers = prepareYamlCompiler(watermarkYaml.replace(
        'sql: SELECT * FROM orders FOR TIMESTAMP AS OF {WATERMARK}',
        'sql_table: orders',
      ));
      await compilers.compiler.compile();

      const query = compilers.createQuery(PostgresQuery, {
        measures: ['orders.count'],
        timeDimensions: [{ dimension: 'orders.created_at', granularity: 'day' }],
        timezone: 'UTC',
      });
      const [description] = query.preAggregations!.preAggregationsDescription();

      expect(description.loadSql[1]).not.toContain('__cube_watermark__:orders.etl');
      // The key reads the watermark, and the group's key isn't one of the table's
      expect(description.invalidateKeyQueries).toEqual([[
        'SELECT MAX(updated_at) FROM orders WHERE updated_at <= $1',
        ['__cube_watermark__:orders.etl'],
        { external: false, renewalThreshold: 10 },
      ]]);
      expect(description.watermarks).toEqual({ 'orders.etl': groupKeyQuery });
      expect(description.refreshGroup).toEqual({ id: 'orders.etl', invalidateKeyQueries: [groupKeyQuery], version: expect.any(String) });
    });

    it('versions a pre-aggregation out of the group with the watermark it reads', async () => {
      const compilers = prepareYamlCompiler(watermarkYaml.replace(
        '        granularity: day\n',
        '        granularity: day\n        scheduled_refresh: false\n',
      ));
      await compilers.compiler.compile();

      const query = compilers.createQuery(PostgresQuery, {
        measures: ['orders.count'],
        timeDimensions: [{ dimension: 'orders.created_at', granularity: 'day' }],
        timezone: 'UTC',
      });
      const [description] = query.preAggregations!.preAggregationsDescription();

      expect(description.refreshGroup).toBeUndefined();
      expect(description.invalidateKeyQueries[description.invalidateKeyQueries.length - 1]).toEqual(groupKeyQuery);
    });

    it('refuses a query value that looks like a WATERMARK param', async () => {
      const compilers = prepareYamlCompiler(watermarkYaml.replace('    dimensions:\n', `    dimensions:
      - name: status
        sql: status
        type: string
`));
      await compilers.compiler.compile();

      // It would read the watermark of any group it names, one the caller can't query included
      const forged = '__cube_watermark__:payroll.load';
      expect(() => compilers.createQuery(PostgresQuery, {
        measures: ['orders.count'],
        filters: [{ or: [{ member: 'orders.status', operator: 'equals', values: ['shipped', forged] }] }],
        timezone: 'UTC',
      })).toThrow("A query value can't start with '__cube_watermark__:'");
      expect(() => compilers.createQuery(PostgresQuery, {
        measures: ['orders.count'],
        expressionParams: [forged],
        timezone: 'UTC',
      })).toThrow("A query value can't start with '__cube_watermark__:'");
      // SECURITY_CONTEXT renders params too, and an auth hook can copy a request value into it
      expect(() => compilers.createQuery(PostgresQuery, {
        measures: ['orders.count'],
        contextSymbols: { securityContext: { tenant: forged } },
        timezone: 'UTC',
      })).toThrow("A query value can't start with '__cube_watermark__:'");
    });

    it('versions a rollup of another cube with the watermark of a grouped cube it joins', async () => {
      const compilers = prepareYamlCompiler(`${watermarkYaml.replace('    dimensions:\n', `    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
`)}
    joins:
      - name: customers
        sql: "{CUBE}.customer_id = {customers.id}"
        relationship: many_to_one

  - name: customers
    sql_table: customers
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: region
        sql: region
        type: string
    pre_aggregations:
      - name: by_region
        measures:
          - orders.count
        dimensions:
          - region
        refresh_key:
          sql: SELECT MAX(updated_at) FROM customers
`);
      await compilers.compiler.compile();

      const query = compilers.createQuery(PostgresQuery, {
        measures: ['orders.count'],
        dimensions: ['customers.region'],
        timezone: 'UTC',
      });
      const [description] = query.preAggregations!.preAggregationsDescription();

      expect(description.preAggregationId).toEqual('customers.by_region');
      expect(description.refreshGroup).toBeUndefined();
      expect(description.invalidateKeyQueries).toEqual([
        ['SELECT MAX(updated_at) FROM customers', [], { external: false, renewalThreshold: 10 }],
        groupKeyQuery,
      ]);
    });

    it('is an error in a cube without a refresh group', async () => {
      const compilers = prepareYamlCompiler(watermarkYaml.replace('    refresh_group: etl\n', ''));
      await compilers.compiler.compile();

      const query = compilers.createQuery(PostgresQuery, { measures: ['orders.count'], dimensions: ['orders.created_at'], timezone: 'UTC' });

      expect(() => query.buildSqlAndParams()).toThrow("WATERMARK is used in cube 'orders', which has no refresh_group");
    });

    it('is an error in the watermark of a group', async () => {
      const compilers = prepareYamlCompiler(
        watermarkYaml.replace('SELECT MAX(loaded_at) FROM etl_runs', 'SELECT MAX(loaded_at) FROM etl_runs WHERE loaded_at > {WATERMARK}')
      );
      await compilers.compiler.compile();

      const query = compilers.createQuery(PostgresQuery, {
        measures: ['orders.count'],
        timeDimensions: [{ dimension: 'orders.created_at', granularity: 'day' }],
        timezone: 'UTC',
      });

      expect(() => query.preAggregations!.preAggregationsDescription())
        .toThrow("The watermark of refresh group 'orders.etl' can't use WATERMARK");
    });

    it('renders in a JavaScript model', async () => {
      const compilers = prepareCompiler({
        fileName: 'main.js',
        content: `
          cube('orders', {
            sql: \`SELECT * FROM orders FOR TIMESTAMP AS OF \${WATERMARK}\`,
            refreshGroup: 'etl',
            refreshGroups: [{ name: 'etl', watermark: { sql: 'SELECT MAX(loaded_at) FROM etl_runs' } }],
            measures: { count: { type: 'count' } },
          });
        `,
      });
      await compilers.compiler.compile();

      const query = compilers.createQuery(PostgresQuery, { measures: ['orders.count'], timezone: 'UTC' });

      expect(query.buildSqlAndParams()[1]).toEqual(['__cube_watermark__:orders.etl']);
    });

    it('is an error in the refresh key of a cube', async () => {
      const compilers = prepareYamlCompiler(watermarkYaml.replace('    refresh_group: etl\n', `    refresh_group: etl
    refresh_key:
      sql: SELECT MAX(id) FROM orders FOR TIMESTAMP AS OF {WATERMARK}
`));
      await compilers.compiler.compile();

      // Its query runs with the cache keys of queries, which have no refresh group state to read
      const query = compilers.createQuery(PostgresQuery, { measures: ['orders.count'], dimensions: ['orders.created_at'], timezone: 'UTC' });
      expect(() => query.cacheKeyQueries()).toThrow("WATERMARK can't be used in the refresh_key of cube 'orders'");
    });

    it('is an error in the source data a rollup lambda unions', async () => {
      const compilers = prepareCompiler({
        fileName: 'main.js',
        content: `
          cube('orders', {
            sql: \`SELECT * FROM orders FOR TIMESTAMP AS OF \${WATERMARK}\`,
            refreshGroup: 'etl',
            refreshGroups: [{ name: 'etl', watermark: { sql: 'SELECT MAX(loaded_at) FROM etl_runs' } }],
            measures: { count: { type: 'count' } },
            dimensions: { createdAt: { sql: 'created_at', type: 'time' } },
            preAggregations: {
              lambda: { type: 'rollupLambda', unionWithSourceData: true, rollups: [CUBE.daily] },
              daily: {
                measures: [CUBE.count],
                timeDimension: CUBE.createdAt,
                granularity: 'day',
                partitionGranularity: 'month',
              },
            },
          });
        `,
      });
      await compilers.compiler.compile();

      const query = compilers.createQuery(PostgresQuery, {
        measures: ['orders.count'],
        timeDimensions: [{ dimension: 'orders.createdAt', granularity: 'day', dateRange: ['2024-01-01', '2024-01-31'] }],
        timezone: 'UTC',
      });

      expect(() => query.buildLambdaQuery()).toThrow(/unions source data of a cube that uses WATERMARK/);
    });
  });

  it('rejects a pre-aggregation in another group than its cube', async () => {
    const { compiler } = prepareYamlCompiler(ordersYaml('other').replace('    refresh_groups:', `    refresh_group: etl
    refresh_groups:
      - name: other
        watermark:
          sql: SELECT 1`));

    await expect(compiler.compile()).rejects.toThrow(
      /Pre-aggregation 'orders.daily' is in refresh group 'orders.other', but its cube is in 'orders.etl'/
    );
  });

  it('rejects a cube in a group that is not defined', async () => {
    const { compiler } = prepareYamlCompiler(ordersYaml('etl').replace('    refresh_groups:', `    refresh_group: missing
    refresh_groups:`));

    await expect(compiler.compile()).rejects.toThrow(/Cube 'orders' references refresh group 'orders.missing', which is not defined/);
  });

  it('reports no follow-on error for a group of a cube that failed to compile', async () => {
    const { compiler } = prepareYamlCompiler(`${ordersYaml('etl').replace('        type: count', '        type: not_a_type')}
  - name: returns
    sql_table: returns
    refresh_group: orders.etl
    measures:
      - name: count
        type: count
`);

    const error = await compiler.compile().then(() => null, (e: Error) => e);
    expect(error?.message).toMatch(/measures.count.type = notAType/);
    expect(error?.message).not.toMatch(/which is not defined/);
  });

  it('rejects a reference to a group that is not defined', async () => {
    const { compiler } = prepareYamlCompiler(ordersYaml('missing'));

    await expect(compiler.compile()).rejects.toThrow(
      /Pre-aggregation 'orders.daily' references refresh group 'orders.missing', which is not defined/
    );
  });

  it('rejects a group of another data source', async () => {
    const { compiler } = prepareYamlCompiler(`${ordersYaml('etl')}
  - name: returns
    sql_table: returns
    data_source: other
    measures:
      - name: count
        type: count
    pre_aggregations:
      - name: total
        measures:
          - count
        refresh_group: orders.etl
`);

    await expect(compiler.compile()).rejects.toThrow(
      /Pre-aggregation 'returns.total' references refresh group 'orders.etl' of another data source/
    );
  });

  it('rejects a pre-aggregation the scheduler does not refresh', async () => {
    const { compiler } = prepareYamlCompiler(
      ordersYaml('etl').replace('refresh_group: etl', 'refresh_group: etl\n        scheduled_refresh: false')
    );

    await expect(compiler.compile()).rejects.toThrow(/has a refresh_group but no scheduled_refresh/);
  });

  it('rejects a rollup_lambda in a group without the advice for a rollup_join', async () => {
    const { compiler } = prepareYamlCompiler(`${ordersYaml('etl')}
      - name: lambda
        type: rollup_lambda
        rollups:
          - daily
        refresh_group: etl
`);

    const error = compiler.compile();
    await expect(error).rejects.toThrow(/\(preAggregations\.lambda\.refreshGroup = etl\) is not allowed/);
    await expect(error).rejects.not.toThrow(/put the rollups it references in the group/);
  });

  it('warns that a rollup_lambda reads the newest tables of grouped rollups', async () => {
    const warning = jest.spyOn(ErrorReporter.prototype, 'warning');

    try {
      const { compiler } = prepareYamlCompiler(`${ordersYaml('etl')}
        partition_granularity: month
      - name: lambda
        type: rollup_lambda
        rollups:
          - daily
`);
      await compiler.compile();

      expect(warning).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringMatching(/^Rollup lambda 'orders.lambda' reads the newest tables of orders.daily, not the tables of their refresh group/),
      }));
    } finally {
      warning.mockRestore();
    }
  });

  it('warns of a rollup_lambda over the rollups of a grouped cube defined after it', async () => {
    const warning = jest.spyOn(ErrorReporter.prototype, 'warning');

    try {
      const { compiler } = prepareYamlCompiler(`
cubes:
  - name: lambdas
    sql_table: orders
    measures:
      - name: count
        type: count
    dimensions:
      - name: created_at
        sql: created_at
        type: time
    pre_aggregations:
      - name: lambda
        type: rollup_lambda
        rollups:
          - orders.daily
  - name: orders
    sql_table: orders
    refresh_group: etl
    refresh_groups:
      - name: etl
        watermark:
          sql: SELECT MAX(loaded_at) FROM etl_runs
    measures:
      - name: count
        type: count
    dimensions:
      - name: created_at
        sql: created_at
        type: time
    pre_aggregations:
      - name: daily
        measures:
          - count
        time_dimension: created_at
        granularity: day
`);
      await compiler.compile();

      expect(warning).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringMatching(/^Rollup lambda 'lambdas.lambda' reads the newest tables of orders.daily, not the tables of their refresh group/),
      }));
    } finally {
      warning.mockRestore();
    }
  });

  it('rejects a group defined twice', async () => {
    const { compiler } = prepareYamlCompiler(
      ordersYaml('etl').replace('    measures:', `      - name: etl
        watermark:
          sql: SELECT 1
    measures:`)
    );

    await expect(compiler.compile()).rejects.toThrow(/Refresh group 'orders.etl' is defined more than once/);
  });
});
