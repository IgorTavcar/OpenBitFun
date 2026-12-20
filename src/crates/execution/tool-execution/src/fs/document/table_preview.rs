//! A bounded prefix of literal CSV/TSV cells for table views, including headerless files.

use serde::Serialize;

const MAX_INPUT: usize = 512 * 1024;
const MAX_ROWS: usize = 1000;
const MAX_COLUMNS: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TablePreview {
    pub column_count: usize,
    pub rows: Vec<Vec<String>>,
    pub truncated: bool,
}

pub fn read(bytes: &[u8], delimiter: u8) -> Result<TablePreview, String> {
    let input = &bytes[..bytes.len().min(MAX_INPUT)];
    if input.contains(&0) {
        return Err("The table preview requires UTF-8 text".into());
    }
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(delimiter)
        .has_headers(false)
        .flexible(true)
        .from_reader(input);
    let mut table = TablePreview {
        rows: Vec::new(),
        column_count: 0,
        truncated: input.len() < bytes.len(),
    };
    let mut record = csv::ByteRecord::new();
    while reader
        .read_byte_record(&mut record)
        .map_err(|e| e.to_string())?
    {
        // EOF inside a quoted field also ends a CSV record. A budget boundary must
        // never manufacture a partial record, including half of a UTF-8 character.
        if input.len() < bytes.len() && reader.position().byte() >= input.len() as u64 {
            break;
        }
        if table.rows.len() == MAX_ROWS {
            table.truncated = true;
            break;
        }
        let mut row = Vec::new();
        for cell in record.iter().take(MAX_COLUMNS) {
            row.push(
                std::str::from_utf8(cell)
                    .map_err(|_| "The table preview requires UTF-8 text")?
                    .to_owned(),
            );
        }
        table.truncated |= row.len() < record.len();
        table.column_count = table.column_count.max(row.len());
        table.rows.push(row);
    }
    Ok(table)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_quoted_newlines_and_trailing_empty_fields() {
        let table = read(
            b"\xef\xbb\xbf\"North, Inc.\",\"a\n\"\"b\"\"\",\r\n1,2\r\n",
            b',',
        )
        .unwrap();
        assert_eq!(table.column_count, 3);
        assert_eq!(table.rows[0], ["North, Inc.", "a\n\"b\"", ""]);
        assert_eq!(table.rows[1], ["1", "2"]);
        assert!(!table.truncated);
    }

    #[test]
    fn omits_incomplete_records_and_marks_wide_files() {
        let input = format!("one,two\n\"{}\nmore\",x", "é".repeat(MAX_INPUT));
        let table = read(input.as_bytes(), b',').unwrap();
        assert_eq!(table.rows, vec![vec!["one", "two"]]);
        assert!(table.truncated);
        let wide = read(",".repeat(100).as_bytes(), b',').unwrap();
        assert_eq!(wide.column_count, MAX_COLUMNS);
        assert!(wide.truncated);
    }
}
