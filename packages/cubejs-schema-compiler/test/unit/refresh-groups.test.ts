import { PostgresQuery } from '../../src/adapter/PostgresQuery';
import { prepareCompiler, prepareYamlCompiler } from './PrepareCompiler';
import { ErrorReporter } from '../../src/compiler/ErrorReporter';

const ordersYaml = (preAggregationRefreshGroup: string) => `
cubes:
  - name: orders
    sql_table: orders
    refresh_groups:
      - name: etl
        refresh_key:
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
    expect(description.refreshGroup).toEqual({ id: 'orders.etl', invalidateKeyQueries: [groupKeyQuery] });
    // A new value of the group's key rebuilds every pre-aggregation of the group
    expect(description.invalidateKeyQueries[description.invalidateKeyQueries.length - 1]).toEqual(groupKeyQuery);
  });

  it.each([
    ['inherits', '', 'SELECT MAX(loaded_at) FROM etl_runs'],
    ['overrides', `
      - name: etl
        refresh_key:
          sql: SELECT MAX(loaded_at) FROM eu_etl_runs`, 'SELECT MAX(loaded_at) FROM eu_etl_runs'],
  ])('puts an inherited pre-aggregation in a group of the cube that %s the group', async (_, etlGroup, groupKeySql) => {
    const compilers = prepareYamlCompiler(`${ordersYaml('etl')}
  - name: orders_eu
    extends: orders
    refresh_groups:
      - name: eu_etl
        refresh_key:
          every: 1 hour${etlGroup}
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

  it('renders an every refresh key', async () => {
    const compilers = prepareCompiler({
      fileName: 'main.js',
      content: `
        cube('orders', {
          sql_table: 'orders',
          refreshGroups: [{ name: 'hourly', refreshKey: { every: '1 hour' } }],
          measures: { count: { type: 'count' } },
          preAggregations: {
            total: { measures: [count], refreshGroup: 'hourly' },
          },
        });
        cube('returns', {
          sql_table: 'returns',
          measures: { count: { type: 'count' } },
          preAggregations: {
            total: { measures: [count], refreshGroup: 'orders.hourly' },
          },
        });
      `,
    });
    await compilers.compiler.compile();

    const query = compilers.createQuery(PostgresQuery, { measures: ['returns.count'], timezone: 'UTC' });
    const [description] = query.preAggregations!.preAggregationsDescription();

    expect(description.refreshGroup.id).toEqual('orders.hourly');
    expect(description.refreshGroup.invalidateKeyQueries[0][0]).toMatch(/FLOOR\(.*3600\) as refresh_key/);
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

  it('rejects a group defined twice', async () => {
    const { compiler } = prepareYamlCompiler(
      ordersYaml('etl').replace('    measures:', `      - name: etl
        refresh_key:
          every: 1 day
    measures:`)
    );

    await expect(compiler.compile()).rejects.toThrow(/Refresh group 'orders.etl' is defined more than once/);
  });
});
