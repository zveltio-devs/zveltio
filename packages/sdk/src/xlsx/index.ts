/**
 * Excel workbooks and ZIP archives, for an extension that hands out or takes in
 * a file: no dependency, and it runs wherever the web platform does.
 */
export { readXlsx } from './read.js';
export {
  writeXlsx,
  XLSX_MAX_TEXT,
  type XlsxCell,
  type XlsxColumn,
  type XlsxSheet,
  xmlText,
} from './write.js';
export { unzip, ZipError, type ZipEntry, zip } from './zip.js';
export { fromXlsxDateTime, toXlsxDateTime } from './zone.js';
