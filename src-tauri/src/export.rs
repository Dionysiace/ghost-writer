use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::Builder;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

#[derive(Default, Clone)]
struct RunStyle {
    bold: bool,
    italic: bool,
    strike: bool,
    code: bool,
}

impl RunStyle {
    fn to_rpr_xml(&self) -> String {
        let mut rpr = String::from("<w:rPr>");
        if self.code {
            rpr.push_str(
                r#"<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="微软雅黑"/>"#,
            );
            rpr.push_str(r#"<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>"#);
            rpr.push_str(r#"<w:sz w:val="20"/><w:szCs w:val="20"/>"#);
        }
        if self.bold {
            rpr.push_str("<w:b/>");
        }
        if self.italic {
            rpr.push_str("<w:i/>");
        }
        if self.strike {
            rpr.push_str("<w:strike/>");
        }
        rpr.push_str("</w:rPr>");
        rpr
    }
}

fn make_run_xml(text: &str, style: &RunStyle) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    for (idx, part) in text.split('\n').enumerate() {
        if idx > 0 {
            out.push_str("<w:r><w:br/></w:r>");
        }
        if !part.is_empty() {
            out.push_str("<w:r>");
            out.push_str(&style.to_rpr_xml());
            out.push_str(r#"<w:t xml:space="preserve">"#);
            out.push_str(&xml_escape(part));
            out.push_str("</w:t></w:r>");
        }
    }
    out
}

fn build_docx_body_xml(markdown: &str) -> String {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TASKLISTS);

    let parser = Parser::new_ext(markdown, options);

    let mut body = String::new();
    let mut style = RunStyle::default();
    let mut in_paragraph = false;
    let mut in_blockquote = false;
    let mut in_code_block = false;
    let mut code_block_buf = String::new();
    let mut list_stack: Vec<Option<u64>> = Vec::new();

    // Table state
    let mut in_table = false;
    let mut in_table_head = false;
    let mut table_rows: Vec<(bool, Vec<String>)> = Vec::new();
    let mut current_row: Vec<String> = Vec::new();
    let mut current_cell = String::new();
    let mut in_cell = false;

    let open_paragraph = |body: &mut String, p_style: Option<&str>, quote: bool| {
        body.push_str("<w:p><w:pPr>");
        if let Some(st) = p_style {
            body.push_str(&format!(r#"<w:pStyle w:val="{}"/>"#, st));
        }
        if quote {
            body.push_str(
                r#"<w:ind w:left="360"/><w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="8A5CF5"/></w:pBdr>"#,
            );
        }
        body.push_str("</w:pPr>");
    };

    for event in parser {
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                let st = match level {
                    HeadingLevel::H1 => "Heading1",
                    HeadingLevel::H2 => "Heading2",
                    HeadingLevel::H3 => "Heading3",
                    HeadingLevel::H4 => "Heading4",
                    HeadingLevel::H5 => "Heading5",
                    HeadingLevel::H6 => "Heading6",
                };
                open_paragraph(&mut body, Some(st), in_blockquote);
                in_paragraph = true;
            }
            Event::End(TagEnd::Heading(_)) => {
                if in_paragraph {
                    body.push_str("</w:p>");
                    in_paragraph = false;
                }
            }
            Event::Start(Tag::Paragraph) => {
                if !in_cell && !in_paragraph {
                    open_paragraph(&mut body, None, in_blockquote);
                    in_paragraph = true;
                }
            }
            Event::End(TagEnd::Paragraph) => {
                if !in_cell && in_paragraph {
                    body.push_str("</w:p>");
                    in_paragraph = false;
                }
            }
            Event::Start(Tag::BlockQuote(_)) => {
                in_blockquote = true;
            }
            Event::End(TagEnd::BlockQuote(_)) => {
                in_blockquote = false;
            }
            Event::Start(Tag::List(start)) => {
                list_stack.push(start);
            }
            Event::End(TagEnd::List(_)) => {
                list_stack.pop();
            }
            Event::Start(Tag::Item) => {
                if in_paragraph {
                    body.push_str("</w:p>");
                }
                let indent = (list_stack.len().saturating_sub(1) as u32) * 360 + 240;
                body.push_str(&format!(
                    r#"<w:p><w:pPr><w:ind w:left="{}"/></w:pPr>"#,
                    indent
                ));
                in_paragraph = true;

                let prefix = match list_stack.last_mut() {
                    Some(Some(num)) => {
                        let s = format!("{}. ", *num);
                        *num += 1;
                        s
                    }
                    _ => "• ".to_string(),
                };
                body.push_str(&make_run_xml(&prefix, &RunStyle::default()));
            }
            Event::End(TagEnd::Item) => {
                if in_paragraph {
                    body.push_str("</w:p>");
                    in_paragraph = false;
                }
            }
            Event::TaskListMarker(checked) => {
                let mark = if checked { "☑ " } else { "☐ " };
                if in_paragraph {
                    body.push_str(&make_run_xml(mark, &RunStyle::default()));
                }
            }
            Event::Start(Tag::CodeBlock(_)) => {
                if in_paragraph {
                    body.push_str("</w:p>");
                    in_paragraph = false;
                }
                in_code_block = true;
                code_block_buf.clear();
            }
            Event::End(TagEnd::CodeBlock) => {
                in_code_block = false;
                let code_style = RunStyle {
                    code: true,
                    ..Default::default()
                };
                body.push_str(
                    r#"<w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F5F5F5"/><w:ind w:left="180" w:right="180"/></w:pPr>"#,
                );
                body.push_str(&make_run_xml(code_block_buf.trim_end_matches('\n'), &code_style));
                body.push_str("</w:p>");
                code_block_buf.clear();
            }
            Event::Start(Tag::Table(_)) => {
                if in_paragraph {
                    body.push_str("</w:p>");
                    in_paragraph = false;
                }
                in_table = true;
                table_rows.clear();
            }
            Event::End(TagEnd::Table) => {
                in_table = false;
                body.push_str(
                    r#"<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders><w:top w:val="single" w:sz="4" w:color="D4D4D4"/><w:left w:val="single" w:sz="4" w:color="D4D4D4"/><w:bottom w:val="single" w:sz="4" w:color="D4D4D4"/><w:right w:val="single" w:sz="4" w:color="D4D4D4"/><w:insideH w:val="single" w:sz="4" w:color="D4D4D4"/><w:insideV w:val="single" w:sz="4" w:color="D4D4D4"/></w:tblBorders></w:tblPr>"#,
                );
                for (is_header, cells) in &table_rows {
                    body.push_str("<w:tr>");
                    for cell_xml in cells {
                        body.push_str("<w:tc>");
                        if *is_header {
                            body.push_str(
                                r#"<w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="F3F3F3"/></w:tcPr>"#,
                            );
                        }
                        body.push_str("<w:p>");
                        body.push_str(cell_xml);
                        body.push_str("</w:p></w:tc>");
                    }
                    body.push_str("</w:tr>");
                }
                body.push_str("</w:tbl>");
                table_rows.clear();
            }
            Event::Start(Tag::TableHead) => {
                in_table_head = true;
                current_row.clear();
            }
            Event::End(TagEnd::TableHead) => {
                if !current_row.is_empty() {
                    table_rows.push((true, std::mem::take(&mut current_row)));
                }
                in_table_head = false;
            }
            Event::Start(Tag::TableRow) => {
                current_row.clear();
            }
            Event::End(TagEnd::TableRow) => {
                if !current_row.is_empty() {
                    table_rows.push((in_table_head, std::mem::take(&mut current_row)));
                }
            }
            Event::Start(Tag::TableCell) => {
                in_cell = true;
                current_cell.clear();
            }
            Event::End(TagEnd::TableCell) => {
                in_cell = false;
                current_row.push(std::mem::take(&mut current_cell));
            }
            Event::Start(Tag::Strong) => style.bold = true,
            Event::End(TagEnd::Strong) => style.bold = false,
            Event::Start(Tag::Emphasis) => style.italic = true,
            Event::End(TagEnd::Emphasis) => style.italic = false,
            Event::Start(Tag::Strikethrough) => style.strike = true,
            Event::End(TagEnd::Strikethrough) => style.strike = false,
            Event::Text(text) => {
                if in_code_block {
                    code_block_buf.push_str(&text);
                } else if in_cell {
                    let mut cell_style = style.clone();
                    if in_table_head {
                        cell_style.bold = true;
                    }
                    current_cell.push_str(&make_run_xml(&text, &cell_style));
                } else {
                    if !in_paragraph && !in_table {
                        open_paragraph(&mut body, None, in_blockquote);
                        in_paragraph = true;
                    }
                    body.push_str(&make_run_xml(&text, &style));
                }
            }
            Event::Code(code) => {
                let mut code_style = style.clone();
                code_style.code = true;
                let xml = make_run_xml(&code, &code_style);
                if in_cell {
                    current_cell.push_str(&xml);
                } else {
                    if !in_paragraph {
                        open_paragraph(&mut body, None, in_blockquote);
                        in_paragraph = true;
                    }
                    body.push_str(&xml);
                }
            }
            Event::SoftBreak | Event::HardBreak => {
                if in_code_block {
                    code_block_buf.push('\n');
                } else if in_cell {
                    current_cell.push_str("<w:r><w:br/></w:r>");
                } else if in_paragraph {
                    body.push_str("<w:r><w:br/></w:r>");
                }
            }
            Event::Rule => {
                if in_paragraph {
                    body.push_str("</w:p>");
                    in_paragraph = false;
                }
                body.push_str(
                    r#"<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="CCCCCC"/></w:pBdr></w:pPr></w:p>"#,
                );
            }
            _ => {}
        }
    }

    if in_paragraph {
        body.push_str("</w:p>");
    }

    if body.is_empty() {
        body.push_str("<w:p/>");
    }

    body
}

const CONTENT_TYPES_XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>"#;

const ROOT_RELS_XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#;

const DOCUMENT_RELS_XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#;

const STYLES_XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="微软雅黑"/>
        <w:sz w:val="22"/>
        <w:szCs w:val="22"/>
        <w:color w:val="222222"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="120" w:line="300" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:pPr><w:spacing w:before="280" w:after="140"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:pPr><w:spacing w:before="200" w:after="100"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading4">
    <w:name w:val="heading 4"/>
    <w:pPr><w:spacing w:before="160" w:after="80"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading5">
    <w:name w:val="heading 5"/>
    <w:rPr><w:b/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading6">
    <w:name w:val="heading 6"/>
    <w:rPr><w:b/><w:color w:val="666666"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
  </w:style>
</w:styles>"#;

/// Exports Markdown content to an OpenXML Word (`.docx`) file atomically.
pub fn export_markdown_to_docx(markdown: &str, target: &Path) -> Result<(), String> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if !parent.exists() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建目录失败 {}: {}", parent.display(), e))?;
    }

    let body_xml = build_docx_body_xml(markdown);
    let document_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    {}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  </w:body>
</w:document>"#,
        body_xml
    );

    let temp_file = Builder::new()
        .prefix(".ghost-writer-docx-")
        .suffix(".tmp")
        .tempfile_in(parent)
        .map_err(|e| format!("创建 Word 临时文件失败: {}", e))?;

    {
        let mut zip = ZipWriter::new(temp_file.as_file());
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        let entries: &[(&str, &str)] = &[
            ("[Content_Types].xml", CONTENT_TYPES_XML),
            ("_rels/.rels", ROOT_RELS_XML),
            ("word/_rels/document.xml.rels", DOCUMENT_RELS_XML),
            ("word/styles.xml", STYLES_XML),
            ("word/document.xml", &document_xml),
        ];

        for (name, content) in entries {
            zip.start_file(*name, opts)
                .map_err(|e| format!("写入 DOCX 条目 {} 失败: {}", name, e))?;
            zip.write_all(content.as_bytes())
                .map_err(|e| format!("写入 DOCX 内容 {} 失败: {}", name, e))?;
        }

        zip.finish()
            .map_err(|e| format!("完成 DOCX 打包失败: {}", e))?;
    }

    temp_file
        .as_file()
        .sync_all()
        .map_err(|e| format!("刷盘失败: {}", e))?;

    temp_file
        .persist(target)
        .map_err(|e| format!("保存 Word 文件失败: {}", e.error))?;

    Ok(())
}

fn find_headless_browser() -> Option<PathBuf> {
    let candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ];
    for candidate in candidates {
        let p = PathBuf::from(candidate);
        if p.exists() {
            return Some(p);
        }
    }
    None
}

fn build_print_html(markdown: &str) -> String {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TASKLISTS);

    let parser = Parser::new_ext(markdown, options);
    let mut html_body = String::new();
    pulldown_cmark::html::push_html(&mut html_body, parser);

    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<style>
  @page {{ size: A4; margin: 18mm 16mm; }}
  body {{
    font-family: "Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif;
    font-size: 14px;
    line-height: 1.75;
    color: #222222;
    margin: 0;
  }}
  h1, h2, h3, h4, h5, h6 {{ color: #222222; page-break-after: avoid; }}
  h1 {{ font-size: 1.8em; margin: 0.8em 0 0.45em; }}
  h2 {{ font-size: 1.5em; margin: 0.8em 0 0.4em; }}
  h3 {{ font-size: 1.25em; margin: 0.7em 0 0.35em; }}
  p {{ margin: 0.55em 0; }}
  blockquote {{
    margin: 0.7em 0;
    padding: 4px 14px;
    border-left: 2px solid #7c3aed;
    color: #5c5c5c;
  }}
  code {{
    font-family: "Cascadia Mono", Consolas, monospace;
    font-size: 0.88em;
    background: #f3f3f3;
    padding: 1px 4px;
    border-radius: 3px;
  }}
  pre {{
    background: #f7f7f7;
    border: 1px solid #e0e0e0;
    border-radius: 4px;
    padding: 10px 12px;
    overflow-x: auto;
    white-space: pre-wrap;
  }}
  pre code {{ background: transparent; padding: 0; }}
  table {{ border-collapse: collapse; width: 100%; margin: 0.8em 0; }}
  th, td {{ border: 1px solid #d4d4d4; padding: 6px 10px; text-align: left; }}
  th {{ background: #f3f3f3; }}
  hr {{ border: none; border-top: 1px solid #d4d4d4; margin: 1em 0; }}
  a {{ color: #7c3aed; }}
</style>
</head>
<body>
{}
</body>
</html>"#,
        html_body
    )
}

/// Exports Markdown content to a vector PDF with full CJK font support via headless Edge/Chrome.
pub fn export_markdown_to_pdf(markdown: &str, target: &Path) -> Result<(), String> {
    let browser = find_headless_browser().ok_or_else(|| {
        "未检测到 Microsoft Edge 或 Chrome，无法导出 PDF。".to_string()
    })?;

    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if !parent.exists() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建目录失败 {}: {}", parent.display(), e))?;
    }

    let html_content = build_print_html(markdown);
    let mut temp_html = Builder::new()
        .prefix(".ghost-writer-print-")
        .suffix(".html")
        .tempfile_in(std::env::temp_dir())
        .map_err(|e| format!("创建临时 HTML 失败: {}", e))?;
    temp_html
        .write_all(html_content.as_bytes())
        .map_err(|e| format!("写入临时 HTML 失败: {}", e))?;
    temp_html
        .flush()
        .map_err(|e| format!("刷新临时 HTML 失败: {}", e))?;

    let temp_pdf_path = parent.join(format!(
        ".ghost-writer-pdf-{}.tmp.pdf",
        uuid::Uuid::new_v4()
    ));

    let html_url = format!(
        "file:///{}",
        temp_html.path().to_string_lossy().replace('\\', "/")
    );
    let pdf_arg = format!("--print-to-pdf={}", temp_pdf_path.to_string_lossy());

    let output = Command::new(&browser)
        .args([
            "--headless=new",
            "--disable-gpu",
            "--no-pdf-header-footer",
            &pdf_arg,
            &html_url,
        ])
        .output()
        .map_err(|e| format!("调用浏览器导出 PDF 失败: {}", e))?;

    if !output.status.success() || !temp_pdf_path.exists() {
        let _ = fs::remove_file(&temp_pdf_path);
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("导出 PDF 失败: {}", stderr.trim()));
    }

    if target.exists() {
        let _ = fs::remove_file(target);
    }
    fs::rename(&temp_pdf_path, target).map_err(|e| {
        let _ = fs::remove_file(&temp_pdf_path);
        format!("保存 PDF 文件失败: {}", e)
    })?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;
    use zip::ZipArchive;

    #[test]
    fn exports_valid_docx_with_chinese_markdown() {
        let dir = tempdir().expect("tempdir");
        let target = dir.path().join("report.docx");
        let md = "# 项目方案\n\n这是**加粗**和`代码`。\n\n- 列表项一\n- 列表项二\n\n> 引用段落\n\n| 列1 | 列2 |\n| --- | --- |\n| 值A | 值B |\n";

        export_markdown_to_docx(md, &target).expect("export docx");
        assert!(target.exists());

        let file = fs::File::open(&target).expect("open docx");
        let mut archive = ZipArchive::new(file).expect("valid zip");
        assert!(archive.by_name("[Content_Types].xml").is_ok());
        assert!(archive.by_name("word/styles.xml").is_ok());

        let mut doc_xml = String::new();
        std::io::Read::read_to_string(
            &mut archive.by_name("word/document.xml").expect("document.xml"),
            &mut doc_xml,
        )
        .expect("read xml");
        assert!(doc_xml.contains("项目方案"));
        assert!(doc_xml.contains("<w:b/>"));
        assert!(doc_xml.contains("<w:tbl>"));
    }

    #[test]
    fn exports_valid_pdf_when_edge_present() {
        if find_headless_browser().is_none() {
            return;
        }
        let dir = tempdir().expect("tempdir");
        let target = dir.path().join("report.pdf");
        let md = "# 中文导出测试\n\n这是一段包含 **加粗** 和列表的测试文档。\n\n- 第一项\n- 第二项\n";

        export_markdown_to_pdf(md, &target).expect("export pdf");
        let bytes = fs::read(&target).expect("read pdf");
        assert!(bytes.starts_with(b"%PDF-"));
        assert!(bytes.len() > 1000);
    }
}
