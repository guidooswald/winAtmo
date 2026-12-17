/**
 * @module renderer/components/DatabaseViewerWindow
 * Read-only SQLite Database Viewer window for inspecting all tables, schemas, and rows in `winatmo-history.sqlite`.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Clock,
  Columns,
  Copy,
  Database,
  FileJson,
  HardDrive,
  KeyRound,
  RefreshCw,
  Search,
  Table2,
  X,
} from 'lucide-react';
import {
  DbBrowserOverview,
  DbTableQueryResult,
  UserSettings,
} from '../types';
import { WindowTopBar } from './WindowTopBar';
import { applyThemeToDocument, setCustomThemes } from '../utils/themes';

const TIMESTAMP_COLUMNS = new Set([
  'ts',
  'time',
  'updated_at',
  'created_at',
  'min_ts',
  'max_ts',
  'last_seen',
  'last_setup',
  'snapshot_expires_at',
]);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isEpochTimestampColumn(colName: string): boolean {
  return TIMESTAMP_COLUMNS.has(colName.toLowerCase());
}

/** Converts Unix epoch seconds or milliseconds into a readable local date-time string. */
function formatEpochTimestamp(value: number): string | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const ms = value > 1e11 ? value : value * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function tryFormatJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !(
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    )
  ) {
    return null;
  }
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return null;
  }
}

/** Dedicated frameless SQLite Database Viewer browsing all tables in `winatmo-history.sqlite`. */
export const DatabaseViewerWindow: React.FC = () => {
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [overview, setOverview] = useState<DbBrowserOverview | null>(null);
  const [selectedTable, setSelectedTable] = useState<string>('');
  const [queryResult, setQueryResult] = useState<DbTableQueryResult | null>(null);
  const [page, setPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(50);
  const [searchInput, setSearchInput] = useState<string>('');
  const [debouncedSearch, setDebouncedSearch] = useState<string>('');
  const [sortBy, setSortBy] = useState<string | undefined>(undefined);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [formatTimestamps, setFormatTimestamps] = useState<boolean>(true);
  const [showSchema, setShowSchema] = useState<boolean>(false);
  const [selectedRowIdx, setSelectedRowIdx] = useState<number | null>(null);
  const [copiedRow, setCopiedRow] = useState<boolean>(false);
  const [loadingOverview, setLoadingOverview] = useState<boolean>(true);
  const [loadingRows, setLoadingRows] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput);
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    const init = async () => {
      try {
        const [s, customList] = await Promise.all([
          window.winatmo.getSettings(),
          window.winatmo.getCustomThemes?.().catch(() => []),
        ]);
        if (Array.isArray(customList)) {
          setCustomThemes(customList);
        }
        setSettings(s);
      } catch {}
    };
    init();

    const unsubSettings = window.winatmo.onSettingsUpdated((next) => {
      setSettings(next);
    });
    const unsubCustomThemes = window.winatmo.onCustomThemesUpdated?.((themes) => {
      setCustomThemes(themes);
      setSettings((prev) => (prev ? { ...prev } : prev));
    });

    return () => {
      unsubSettings();
      unsubCustomThemes?.();
    };
  }, []);

  useEffect(() => {
    if (settings?.theme) {
      applyThemeToDocument(settings.theme);
    }
  }, [settings?.theme]);

  const loadOverview = useCallback(async () => {
    setLoadingOverview(true);
    setError(null);
    try {
      const ov = await window.winatmo.getDatabaseOverview();
      setOverview(ov);
      setSelectedTable((prev) => {
        if (prev && ov.tables.some((t) => t.name === prev)) return prev;
        return ov.tables[0]?.name || '';
      });
    } catch (err: any) {
      setError(err?.message || 'Failed to read database tables.');
    } finally {
      setLoadingOverview(false);
    }
  }, []);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  const loadRows = useCallback(async () => {
    if (!selectedTable) return;
    setLoadingRows(true);
    setError(null);
    try {
      const res = await window.winatmo.queryDatabaseTable({
        table: selectedTable,
        page,
        pageSize,
        search: debouncedSearch,
        sortBy,
        sortDir,
      });
      setQueryResult(res);
      if (res.page !== page) {
        setPage(res.page);
      }
      setSelectedRowIdx(null);
    } catch (err: any) {
      setError(err?.message || 'Failed to query table rows.');
    } finally {
      setLoadingRows(false);
    }
  }, [selectedTable, page, pageSize, debouncedSearch, sortBy, sortDir]);

  useEffect(() => {
    loadRows();
  }, [loadRows]);

  const handleSelectTable = (tableName: string) => {
    if (tableName === selectedTable) return;
    setSelectedTable(tableName);
    setPage(1);
    setSearchInput('');
    setDebouncedSearch('');
    setSortBy(undefined);
    setSortDir('desc');
    setSelectedRowIdx(null);
  };

  const handleSortColumn = (colName: string) => {
    const activeSortBy = queryResult?.sortBy || sortBy;
    const activeSortDir = queryResult?.sortDir || sortDir;
    if (activeSortBy === colName) {
      setSortDir(activeSortDir === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(colName);
      setSortDir(isEpochTimestampColumn(colName) ? 'desc' : 'asc');
    }
    setPage(1);
  };

  const handleRefreshAll = async () => {
    await Promise.all([loadOverview(), loadRows()]);
  };

  const activeTableMeta = useMemo(
    () => overview?.tables.find((t) => t.name === selectedTable) || null,
    [overview, selectedTable]
  );

  const selectedRow = useMemo(() => {
    if (selectedRowIdx === null || !queryResult) return null;
    return queryResult.rows[selectedRowIdx] ?? null;
  }, [selectedRowIdx, queryResult]);

  const handleCopyRowJson = async () => {
    if (!selectedRow) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(selectedRow, null, 2));
      setCopiedRow(true);
      window.setTimeout(() => setCopiedRow(false), 1800);
    } catch {}
  };

  const totalPages = queryResult
    ? Math.max(1, Math.ceil(queryResult.filteredRows / queryResult.pageSize))
    : 1;
  const startRow =
    queryResult && queryResult.filteredRows > 0
      ? (queryResult.page - 1) * queryResult.pageSize + 1
      : 0;
  const endRow = queryResult
    ? Math.min(queryResult.filteredRows, queryResult.page * queryResult.pageSize)
    : 0;

  const theme = settings?.theme || 'fluent-dark';
  const dbFileName = useMemo(() => {
    const raw = overview?.dbPath || 'winatmo-history.sqlite';
    const parts = raw.split(/[\\/]/);
    return parts[parts.length - 1] || 'winatmo-history.sqlite';
  }, [overview?.dbPath]);

  return (
    <div
      className={`app-shell db-viewer-shell theme-${theme} platform-${
        window.winatmo?.platform || 'win32'
      }`}
    >
      <WindowTopBar
        title="winAtmo • SQLite Database Viewer"
        currentTheme={theme}
        onThemeChange={(nextTheme) =>
          window.winatmo.updateSettings({ theme: nextTheme })
        }
      />

      <div className="db-viewer-body">
        {/* Left Table Directory Sidebar */}
        <aside className="db-viewer-sidebar">
          <div className="db-viewer-sidebar-head">
            <div className="db-viewer-db-title">
              <Database size={15} className="accent-icon" />
              <span title={overview?.dbPath || ''}>{dbFileName}</span>
            </div>
            <button
              type="button"
              className="db-viewer-icon-btn"
              onClick={handleRefreshAll}
              disabled={loadingOverview || loadingRows}
              title="Refresh tables and row counts"
              aria-label="Refresh tables"
            >
              <RefreshCw
                size={13}
                className={loadingOverview || loadingRows ? 'spin' : ''}
              />
            </button>
          </div>

          <div className="db-viewer-db-meta">
            <span>
              <HardDrive size={12} />{' '}
              {overview ? formatBytes(overview.fileSizeBytes) : '--'}
            </span>
            <span>
              <Table2 size={12} /> {overview?.tables.length ?? 0} tables
            </span>
          </div>

          <div className="db-viewer-table-list" role="listbox" aria-label="Database tables">
            {(overview?.tables || []).map((tbl) => {
              const isActive = tbl.name === selectedTable;
              return (
                <button
                  key={tbl.name}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  className={`db-viewer-table-item ${isActive ? 'active' : ''}`}
                  onClick={() => handleSelectTable(tbl.name)}
                >
                  <span className="db-viewer-table-item-name" title={tbl.name}>
                    <Table2 size={13} />
                    <span>{tbl.name}</span>
                  </span>
                  <span className="db-viewer-table-badge">
                    {tbl.rowCount.toLocaleString()}
                  </span>
                </button>
              );
            })}
            {!loadingOverview && (overview?.tables.length || 0) === 0 && (
              <div className="db-viewer-empty-muted">No user tables found.</div>
            )}
          </div>
        </aside>

        {/* Right Workspace */}
        <section className="db-viewer-main">
          <div className="db-viewer-toolbar">
            <div className="db-viewer-toolbar-title">
              <h2>{selectedTable || 'Select a table'}</h2>
              {queryResult && (
                <span className="db-viewer-row-summary">
                  {queryResult.filteredRows === queryResult.totalRows
                    ? `${startRow}–${endRow} of ${queryResult.totalRows.toLocaleString()} rows`
                    : `${startRow}–${endRow} of ${queryResult.filteredRows.toLocaleString()} matching (${queryResult.totalRows.toLocaleString()} total)`}
                </span>
              )}
            </div>

            <div className="db-viewer-toolbar-controls">
              <div className="db-viewer-search-wrap">
                <Search size={13} className="db-viewer-search-icon" />
                <input
                  type="text"
                  className="text-input db-viewer-search-input"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="Filter rows across columns..."
                  aria-label="Filter table rows"
                />
                {searchInput && (
                  <button
                    type="button"
                    className="db-viewer-clear-search"
                    onClick={() => setSearchInput('')}
                    title="Clear filter"
                    aria-label="Clear filter"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              <select
                className="select-input db-viewer-pagesize-select"
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
                aria-label="Rows per page"
                title="Rows per page"
              >
                <option value={25}>25 / page</option>
                <option value={50}>50 / page</option>
                <option value={100}>100 / page</option>
                <option value={200}>200 / page</option>
              </select>

              <button
                type="button"
                className={`action-btn subtle db-viewer-toggle-btn ${
                  formatTimestamps ? 'is-active' : ''
                }`}
                onClick={() => setFormatTimestamps((v) => !v)}
                title="Toggle human-readable timestamp formatting vs raw Unix epoch values"
              >
                <Clock size={13} />
                Timestamps
              </button>

              <button
                type="button"
                className={`action-btn subtle db-viewer-toggle-btn ${
                  showSchema ? 'is-active' : ''
                }`}
                onClick={() => setShowSchema((v) => !v)}
                title="Show or hide table column definitions"
              >
                <Columns size={13} />
                Schema ({activeTableMeta?.columns.length ?? 0})
              </button>
            </div>
          </div>

          {error && (
            <div className="error-banner db-viewer-error">
              <span>{error}</span>
            </div>
          )}

          {showSchema && activeTableMeta && (
            <div className="db-viewer-schema-strip">
              {activeTableMeta.columns.map((col) => (
                <div key={col.name} className="db-viewer-schema-chip">
                  <span className="db-viewer-schema-col">{col.name}</span>
                  <span className="db-viewer-schema-type">{col.type}</span>
                  {col.pk > 0 && (
                    <span className="db-viewer-schema-tag pk">
                      <KeyRound size={10} /> PK
                    </span>
                  )}
                  {col.notNull && (
                    <span className="db-viewer-schema-tag">NOT NULL</span>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="db-viewer-grid-wrap">
            {queryResult && queryResult.columns.length > 0 ? (
              <table className="db-viewer-table">
                <thead>
                  <tr>
                    {queryResult.columns.map((col) => {
                      const isSorted = queryResult.sortBy === col.name;
                      return (
                        <th key={col.name}>
                          <button
                            type="button"
                            className={`db-viewer-sort-btn ${
                              isSorted ? 'is-sorted' : ''
                            }`}
                            onClick={() => handleSortColumn(col.name)}
                            title={`Sort by ${col.name} (${col.type})`}
                          >
                            <span className="db-viewer-th-name">{col.name}</span>
                            {col.pk > 0 && (
                              <KeyRound size={10} className="db-viewer-pk-icon" />
                            )}
                            {isSorted ? (
                              queryResult.sortDir === 'asc' ? (
                                <ArrowUp size={12} />
                              ) : (
                                <ArrowDown size={12} />
                              )
                            ) : (
                              <ArrowUpDown size={11} className="muted-sort-icon" />
                            )}
                          </button>
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {queryResult.rows.map((row, rIdx) => {
                    const isSelected = selectedRowIdx === rIdx;
                    return (
                      <tr
                        key={rIdx}
                        className={isSelected ? 'is-selected' : ''}
                        onClick={() =>
                          setSelectedRowIdx((prev) => (prev === rIdx ? null : rIdx))
                        }
                      >
                        {queryResult.columns.map((col) => {
                          const rawVal = row[col.name];
                          if (rawVal === null || rawVal === undefined) {
                            return (
                              <td key={col.name}>
                                <span className="db-viewer-null">NULL</span>
                              </td>
                            );
                          }

                          const isNum = typeof rawVal === 'number';
                          const formattedTs =
                            formatTimestamps &&
                            isNum &&
                            isEpochTimestampColumn(col.name)
                              ? formatEpochTimestamp(rawVal)
                              : null;

                          const displayStr = formattedTs
                            ? formattedTs
                            : isNum
                            ? String(rawVal)
                            : rawVal;

                          return (
                            <td
                              key={col.name}
                              className={isNum && !formattedTs ? 'is-numeric' : ''}
                              title={
                                formattedTs
                                  ? `${formattedTs} (raw: ${rawVal})`
                                  : String(rawVal)
                              }
                            >
                              <span className="db-viewer-cell-text">
                                {displayStr}
                              </span>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                  {!loadingRows && queryResult.rows.length === 0 && (
                    <tr>
                      <td
                        colSpan={queryResult.columns.length}
                        className="db-viewer-empty-cell"
                      >
                        {debouncedSearch
                          ? `No rows in "${selectedTable}" matched "${debouncedSearch}".`
                          : `Table "${selectedTable}" has 0 rows.`}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            ) : (
              <div className="db-viewer-empty-muted">
                {loadingRows || loadingOverview
                  ? 'Loading database table...'
                  : 'No columns to display.'}
              </div>
            )}
          </div>

          {/* Row Detail Inspector */}
          {selectedRow && queryResult && (
            <div className="db-viewer-inspector">
              <div className="db-viewer-inspector-head">
                <span className="db-viewer-inspector-title">
                  <FileJson size={14} /> Row Inspector ({selectedTable})
                </span>
                <div className="db-viewer-inspector-actions">
                  <button
                    type="button"
                    className="action-btn subtle"
                    onClick={handleCopyRowJson}
                  >
                    {copiedRow ? <Check size={12} /> : <Copy size={12} />}
                    {copiedRow ? 'Copied JSON' : 'Copy JSON'}
                  </button>
                  <button
                    type="button"
                    className="db-viewer-icon-btn"
                    onClick={() => setSelectedRowIdx(null)}
                    title="Close row inspector"
                    aria-label="Close row inspector"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
              <div className="db-viewer-inspector-fields">
                {queryResult.columns.map((col) => {
                  const val = selectedRow[col.name];
                  const isNum = typeof val === 'number';
                  const formattedTs =
                    isNum && isEpochTimestampColumn(col.name)
                      ? formatEpochTimestamp(val)
                      : null;
                  const prettyJson =
                    typeof val === 'string' ? tryFormatJson(val) : null;

                  return (
                    <div key={col.name} className="db-viewer-inspector-field">
                      <div className="db-viewer-inspector-key">
                        <span>{col.name}</span>
                        <small>{col.type}</small>
                      </div>
                      <div className="db-viewer-inspector-val">
                        {val === null || val === undefined ? (
                          <span className="db-viewer-null">NULL</span>
                        ) : prettyJson ? (
                          <pre>{prettyJson}</pre>
                        ) : formattedTs ? (
                          <span>
                            {formattedTs}{' '}
                            <span className="db-viewer-raw-hint">(raw: {val})</span>
                          </span>
                        ) : (
                          <span>{String(val)}</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Pagination Footer */}
          <div className="db-viewer-footer">
            <span className="db-viewer-footer-info">
              Page {queryResult?.page ?? page} of {totalPages.toLocaleString()}
              {sortBy || queryResult?.sortBy
                ? ` • Sorted by ${queryResult?.sortBy || sortBy} ${(
                    queryResult?.sortDir || sortDir
                  ).toUpperCase()}`
                : ''}
            </span>
            <div className="db-viewer-pagination">
              <button
                type="button"
                className="action-btn subtle"
                disabled={page <= 1 || loadingRows}
                onClick={() => setPage(1)}
                title="First page"
                aria-label="First page"
              >
                <ChevronsLeft size={13} />
              </button>
              <button
                type="button"
                className="action-btn subtle"
                disabled={page <= 1 || loadingRows}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft size={13} />
                Prev
              </button>
              <button
                type="button"
                className="action-btn subtle"
                disabled={page >= totalPages || loadingRows}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                Next
                <ChevronRight size={13} />
              </button>
              <button
                type="button"
                className="action-btn subtle"
                disabled={page >= totalPages || loadingRows}
                onClick={() => setPage(totalPages)}
                title="Last page"
                aria-label="Last page"
              >
                <ChevronsRight size={13} />
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
