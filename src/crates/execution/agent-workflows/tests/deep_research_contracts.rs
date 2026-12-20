//! DeepResearch report and citation contracts.
use openbitfun_agent_workflows::deep_research::renumber_research_report;

#[test]
fn deep_research_citation_renumber_owner_preserves_report_and_display_map_contracts() {
    let report = "\
# Deep Research Report

> Summary mentioning cit_005 first.

## Findings

- Cited claim with cit_001 here.
- A pair: [cit_005, cit_001].
- Rejected reference cit_002 should be flagged.

## Citation Index

| ID | Claim | Source |
|----|-------|--------|
| cit_001 | claim a | u1 |
| cit_002 | claim b | u2 |
| cit_005 | claim c | u3 |
";
    let registry = "\
cit_001 | claim a | url=u1 | authority=high | status=ACCEPTED
cit_002 | claim b | url=u2 | authority=low | status=REJECTED | reason=contradicted
cit_005 | claim c | url=u3 | authority=medium
";

    let output = renumber_research_report(report, Some(registry));

    assert_eq!(output.stats.citations_renumbered, 2);
    assert_eq!(output.stats.rejected_refs_in_body, 1);
    assert_eq!(output.stats.rejected_index_rows_dropped, 1);

    assert!(output.report.contains("mentioning [1] first"));
    assert!(output.report.contains("claim with [2] here"));
    assert!(output.report.contains("A pair: [1],[2]"));
    assert!(output.report.contains("cit_002 (rejected)"));

    let index_section = output
        .report
        .split("## Citation Index")
        .nth(1)
        .expect("citation index");
    assert!(index_section.contains("[1] cit_005"));
    assert!(index_section.contains("[2] cit_001"));
    assert!(!index_section.contains("cit_002"));

    let entries = output
        .display_map
        .iter()
        .map(|entry| (entry.display.as_str(), entry.internal.as_str()))
        .collect::<Vec<_>>();
    assert_eq!(entries, vec![("[1]", "cit_005"), ("[2]", "cit_001")]);
}

#[test]
fn deep_research_citation_renumber_owner_is_idempotent_without_citations() {
    let report = "# Report\n\nNo internal citation ids here.\n";
    let output = renumber_research_report(report, None);

    assert_eq!(output.report, report);
    assert_eq!(output.stats.citations_renumbered, 0);
    assert!(output.display_map.is_empty());
}

#[test]
fn deep_research_citation_index_heading_aliases_keep_rows_in_numeric_order() {
    for heading in [
        "Citation Index",
        "引用索引",
        "引用列表",
        "引文索引",
        "引文列表",
    ] {
        let mut report = String::from("# Report\n\n");
        for id in (1..=12).rev() {
            report.push_str(&format!("Claim cit_{id:03}.\n"));
        }
        report.push_str(&format!(
            "\n## {heading}\n\n| ID | Claim |\n|----|-------|\n"
        ));
        for id in 1..=12 {
            report.push_str(&format!("| cit_{id:03} | claim {id} |\n"));
        }
        report.push_str("| cit_013 | rejected claim |\n");

        let output = renumber_research_report(
            &report,
            Some("cit_013 | rejected claim | status=REJECTED\n"),
        );

        assert_eq!(output.stats.citations_renumbered, 12, "{heading}");
        assert_eq!(output.stats.rejected_refs_in_body, 0, "{heading}");
        assert_eq!(output.stats.rejected_index_rows_dropped, 1, "{heading}");

        let expected_rows = (1..=12)
            .map(|display| {
                let internal = 13 - display;
                format!("| [{display}] cit_{internal:03} | claim {internal} |")
            })
            .collect::<Vec<_>>();
        let actual_rows = output
            .report
            .lines()
            .filter(|line| line.starts_with("| ["))
            .collect::<Vec<_>>();
        assert_eq!(actual_rows, expected_rows, "{heading}");
        assert_eq!(
            renumber_research_report(&output.report, None).report,
            output.report,
            "rerunning must preserve the sorted report for {heading}"
        );
    }
}

fn report_with_numbered_index(body: &str) -> String {
    let mut report =
        format!("# Report\n\n{body}\n\n## 引文索引\n\n| ID | Source |\n|----|--------|\n");
    for id in 1..=14 {
        report.push_str(&format!("| [{id}] | source {id} |\n"));
    }
    report
}

#[test]
fn deep_research_reviews_numbered_citation_groups() {
    for (body, expected) in [
        ("Claim [12][5][13][14].", "Claim [5],[12]-[14]."),
        ("Claim [14], [5], [12], [13], [12].", "Claim [5],[12]-[14]."),
        ("Claim [1, 2, 3, 5].", "Claim [1]-[3],[5]."),
        ("Claim [7] [6].", "Claim [6],[7]."),
        ("Claim [12]–[14]，[5].", "Claim [5],[12]-[14]."),
        ("Claim [99][5].", "Claim [99][5]."),
        ("Claim [1]-[999999999].", "Claim [1]-[999999999]."),
        ("Claim [14]-[12].", "Claim [14]-[12]."),
        ("Claim [1]-[3]-[5].", "Claim [1]-[3]-[5]."),
        ("Claim [1][2]\n[4][3].", "Claim [1],[2]\n[3],[4]."),
    ] {
        let report = report_with_numbered_index(body);
        let output = renumber_research_report(&report, None);
        assert_eq!(
            output.report,
            report_with_numbered_index(expected),
            "{body}"
        );
        assert!(output.display_map.is_empty());
        assert_eq!(
            renumber_research_report(&output.report, None).report,
            output.report,
            "citation review must be idempotent"
        );
    }
    let without_index = "# Report\n\nArray [12][5][13][14].\n";
    assert_eq!(
        renumber_research_report(without_index, None).report,
        without_index,
        "numeric brackets without a citation registry must stay unchanged"
    );
}

#[test]
fn deep_research_reviews_groups_after_assigning_display_numbers() {
    let mut report = String::from("# Report\n\n");
    for id in 1..=14 {
        report.push_str(&format!("Source cit_{id:03}.\n"));
    }
    report.push_str(
        "\nAdjacent [cit_012][cit_005][cit_013][cit_014].\n\
         Grouped [cit_012, cit_005, cit_013, cit_014].\n\n\
         ## Citation Index\n\n| ID | Source |\n|----|--------|\n",
    );
    for id in 1..=14 {
        report.push_str(&format!("| cit_{id:03} | source {id} |\n"));
    }
    let output = renumber_research_report(&report, None);
    assert!(output.report.contains("Adjacent [5],[12]-[14]."));
    assert!(output.report.contains("Grouped [5],[12]-[14]."));
    assert_eq!(output.display_map.len(), 14);
    assert_eq!(output.display_map[4].internal, "cit_005");
    assert_eq!(output.display_map[11].internal, "cit_012");
}

#[test]
fn deep_research_citation_review_preserves_markdown_code_and_links() {
    let body = r#"Literal `[12][5][13][14]`.

```text
[12][5][13][14]
```

    [12][5][13][14]

[Paper [12][5][13][14]](https://example.org/paper)

https://example.org/[12][5][13][14]

[2][3]

[3]: https://example.org/reference

Escaped \[12][5][13][14].

Prose [12][5][13][14]."#;
    let report = report_with_numbered_index(body);
    let output = renumber_research_report(&report, None);
    assert_eq!(
        output.report,
        report.replacen("Prose [12][5][13][14].", "Prose [5],[12]-[14].", 1)
    );
}
