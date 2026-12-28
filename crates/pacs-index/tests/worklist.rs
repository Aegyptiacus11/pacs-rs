mod common;

use dicom_core::{DataElement, PrimitiveValue, Tag, VR};
use pacs_core::Instance;
use pacs_core::public_ids;
use pacs_core::real::RealSeries;
use pacs_index::{
    Index, Level, NewInstance, PatientQuery, PatientSort, WorklistQuery, WorklistSort,
};

/// A one-slice study of its own patient: this date, description, sex and modality.
async fn study(index: &Index, seed: u32, date: &str, description: &str, sex: &str, modality: &str) {
    let series = RealSeries::new(seed, 1).born("19700101");
    let bytes = series.slice_bytes(0);
    let mut instance = Instance::from_bytes(&bytes).unwrap();
    for (tag, vr, value) in [
        (Tag(0x0008, 0x0020), VR::DA, date),
        (Tag(0x0008, 0x1030), VR::LO, description),
        (Tag(0x0010, 0x0040), VR::CS, sex),
        (Tag(0x0008, 0x0060), VR::CS, modality),
    ] {
        instance
            .object
            .put(DataElement::new(tag, vr, PrimitiveValue::from(value)));
    }
    let new = NewInstance::new(&instance, series.instance_uid(0), bytes.len()).unwrap();
    index.record(&new).await.unwrap();
}

fn descriptions(page: &[pacs_index::WorklistStudy]) -> Vec<String> {
    page.iter()
        .map(|s| s.main_tags["StudyDescription"].as_str().unwrap().to_owned())
        .collect()
}

fn all() -> WorklistQuery {
    WorklistQuery {
        limit: 100,
        descending: true,
        ..WorklistQuery::default()
    }
}

#[tokio::test]
async fn the_list_is_filtered_sorted_and_paged_in_the_index() {
    for index in common::indexes().await {
        study(&index, 91, "20260110", "CT CHEST", "F", "CT").await;
        study(&index, 92, "20260220", "MR LIVER", "M", "MR").await;
        study(&index, 93, "20260305", "CT ABDOMEN 100%", "", "CT").await;
        study(&index, 94, "20250701", "XR HAND", "F", "CR").await;

        // newest first, then a page of two, then the next
        let (page, total) = index.worklist(&all()).await.unwrap();
        assert_eq!(total, 4);
        assert_eq!(
            descriptions(&page),
            ["CT ABDOMEN 100%", "MR LIVER", "CT CHEST", "XR HAND"]
        );
        let (page, total) = index
            .worklist(&WorklistQuery {
                limit: 2,
                offset: 2,
                ..all()
            })
            .await
            .unwrap();
        assert_eq!(
            (descriptions(&page), total),
            (vec!["CT CHEST".into(), "XR HAND".into()], 4)
        );
        assert_eq!(page[0].modalities, ["CT"]);
        assert_eq!((page[0].series, page[0].instances), (1, 1));

        // a date range, both ends included
        let q = WorklistQuery {
            from: Some("20260110".into()),
            to: Some("20260220".into()),
            ..all()
        };
        assert_eq!(
            descriptions(&index.worklist(&q).await.unwrap().0),
            ["MR LIVER", "CT CHEST"]
        );
        // modalities, sexes ("O": neither F nor M)
        let q = WorklistQuery {
            modalities: vec!["CT".into(), "CR".into()],
            ..all()
        };
        assert_eq!(index.worklist(&q).await.unwrap().1, 3);
        let q = WorklistQuery {
            sexes: vec!["O".into()],
            ..all()
        };
        assert_eq!(
            descriptions(&index.worklist(&q).await.unwrap().0),
            ["CT ABDOMEN 100%"]
        );
        // words, in any case, in any field; % is itself
        let q = WorklistQuery {
            words: vec!["ct".into(), "abd".into()],
            ..all()
        };
        assert_eq!(
            descriptions(&index.worklist(&q).await.unwrap().0),
            ["CT ABDOMEN 100%"]
        );
        let q = WorklistQuery {
            words: vec!["0%".into()],
            ..all()
        };
        assert_eq!(index.worklist(&q).await.unwrap().1, 1);
        let q = WorklistQuery {
            words: vec!["nema-92".into()],
            ..all()
        };
        assert_eq!(
            descriptions(&index.worklist(&q).await.unwrap().0),
            ["MR LIVER"]
        );
        // one patient
        let patient = public_ids::patient("NEMA-94");
        let q = WorklistQuery {
            patient: Some(patient.clone()),
            ..all()
        };
        assert_eq!(
            descriptions(&index.worklist(&q).await.unwrap().0),
            ["XR HAND"]
        );
        // sorted by description, A to Z
        let q = WorklistQuery {
            sort: WorklistSort::Description,
            descending: false,
            ..all()
        };
        assert_eq!(
            descriptions(&index.worklist(&q).await.unwrap().0),
            ["CT ABDOMEN 100%", "CT CHEST", "MR LIVER", "XR HAND"]
        );

        // the age at the study (born 1970-01-01): 55 in 2025, 56 in 2026; ranges open or closed
        let q = WorklistQuery {
            ages: vec![(None, Some(55))],
            ..all()
        };
        assert_eq!(
            descriptions(&index.worklist(&q).await.unwrap().0),
            ["XR HAND"]
        );
        let q = WorklistQuery {
            ages: vec![(Some(56), None)],
            ..all()
        };
        assert_eq!(index.worklist(&q).await.unwrap().1, 3);
        let q = WorklistQuery {
            ages: vec![(Some(0), Some(17)), (Some(56), Some(56))],
            ..all()
        };
        assert_eq!(index.worklist(&q).await.unwrap().1, 3);
        let q = WorklistQuery {
            ages: vec![(Some(0), Some(17))],
            ..all()
        };
        assert_eq!(index.worklist(&q).await.unwrap().1, 0);

        // the totals of a filtered list
        let q = WorklistQuery {
            from: Some("20260101".into()),
            ..all()
        };
        let summary = index.worklist_summary(&q).await.unwrap();
        assert_eq!(
            (
                summary.patients,
                summary.studies,
                summary.series,
                summary.instances
            ),
            (3, 3, 3, 3)
        );
        assert_eq!(
            summary.by_modality,
            [("CT".to_owned(), 2), ("MR".to_owned(), 1)]
        );

        // the filters' choices
        let facets = index.worklist_facets(&all()).await.unwrap();
        assert_eq!(
            facets.modalities,
            [
                ("CR".to_owned(), 1),
                ("CT".to_owned(), 2),
                ("MR".to_owned(), 1)
            ]
        );
        assert_eq!(
            facets.sexes,
            [
                ("F".to_owned(), 2),
                ("M".to_owned(), 1),
                ("O".to_owned(), 1)
            ]
        );
        assert_eq!(facets.dates.len(), 4);
        assert_eq!(facets.ages, [("55".to_owned(), 1), ("56".to_owned(), 3)]);
        assert_eq!(
            index
                .worklist_facets(&WorklistQuery {
                    patient: Some(patient.clone()),
                    ..all()
                })
                .await
                .unwrap()
                .dates,
            [("20250701".to_owned(), 1)]
        );
    }
}

fn pairs(list: &[(&str, i64)]) -> Vec<(String, i64)> {
    list.iter().map(|(v, n)| ((*v).to_owned(), *n)).collect()
}

#[tokio::test]
async fn each_filter_counts_what_choosing_it_would_find() {
    for index in common::indexes().await {
        study(&index, 71, "20260110", "CT CHEST", "F", "CT").await;
        study(&index, 72, "20260220", "MR LIVER", "M", "MR").await;
        study(&index, 73, "20250305", "CT ABDOMEN", "M", "CT").await;
        let facets = index
            .worklist_facets(&WorklistQuery {
                modalities: vec!["CT".into()],
                from: Some("20260101".into()),
                ..all()
            })
            .await
            .unwrap();
        // the modality chosen leaves the others' counts, within the dates
        assert_eq!(facets.modalities, pairs(&[("CT", 1), ("MR", 1)]));
        // the dates chosen leave the other dates, within the modality
        assert_eq!(facets.dates, pairs(&[("20250305", 1), ("20260110", 1)]));
        // what is not chosen is counted within both
        assert_eq!(facets.sexes, pairs(&[("F", 1)]));
        assert_eq!(facets.ages, pairs(&[("56", 1)]));
        let none = index
            .worklist_facets(&WorklistQuery {
                words: vec!["nothing".into()],
                ..all()
            })
            .await
            .unwrap();
        assert_eq!(none, Default::default());
    }
}

#[tokio::test]
async fn the_statistics_add_up_and_say_what_is_not_recorded() {
    for index in common::indexes().await {
        study(&index, 61, "20260110", "CT CHEST", "F", "CT").await;
        study(&index, 62, "20260220", "MR LIVER", "M", "MR").await;
        study(&index, 63, "20250305", "CT ABDOMEN", "", "CT").await;
        study(&index, 64, "", "XR HAND", "X", "CR").await;
        let s = index.worklist_statistics(&all()).await.unwrap();
        assert_eq!((s.patients, s.studies, s.series, s.instances), (4, 4, 4, 4));
        assert_eq!(s.sexes, pairs(&[("", 1), ("F", 1), ("M", 1), ("O", 1)]));
        assert_eq!(s.years, pairs(&[("", 1), ("2025", 1), ("2026", 2)]));
        let ages: i64 = s.ages.iter().map(|(_, n)| n).sum();
        assert_eq!(ages, 4);
        assert!(s.ages.contains(&(String::new(), 1)), "{:?}", s.ages);
        let makers: i64 = s.manufacturers.iter().map(|(_, n)| n).sum();
        assert_eq!(makers, 4);
        let by: Vec<_> = s
            .modalities
            .iter()
            .map(|m| (m.modality.as_str(), m.studies, m.instances))
            .collect();
        assert_eq!(by, [("CT", 2, 2), ("CR", 1, 1), ("MR", 1, 1)]);
        // the bytes of the files, by modality and by month received alike
        assert!(s.bytes > 0);
        assert_eq!(s.modalities.iter().map(|m| m.bytes).sum::<i64>(), s.bytes);
        assert_eq!(s.received.len(), 1);
        assert_eq!((s.received[0].1, s.received[0].2), (4, s.bytes));
        assert!(s.received[0].0.starts_with("20"), "{:?}", s.received);

        // of the studies chosen only; of none, nothing
        let ct = WorklistQuery {
            modalities: vec!["CT".into()],
            ..all()
        };
        let s = index.worklist_statistics(&ct).await.unwrap();
        assert_eq!((s.studies, s.modalities.len()), (2, 1));
        let none = WorklistQuery {
            words: vec!["nothing".into()],
            ..all()
        };
        assert_eq!(
            index.worklist_statistics(&none).await.unwrap(),
            Default::default()
        );
    }
}

#[tokio::test]
async fn a_patient_with_several_studies_has_one_sex() {
    for index in common::indexes().await {
        study_of(&index, 111, 7, "20250105", "CT").await;
        study_of(&index, 112, 7, "20260310", "MR").await;
        let s = index.worklist_statistics(&all()).await.unwrap();
        assert_eq!((s.patients, s.studies), (1, 2));
        assert_eq!(s.sexes.iter().map(|(_, n)| n).sum::<i64>(), 1);
    }
}

/// A one-slice study of patient `patient` (SYN<patient>), on `date`, of `modality`.
async fn study_of(index: &Index, seed: u32, patient: u32, date: &str, modality: &str) {
    let series = RealSeries::new(seed, 1).for_patient(patient);
    let bytes = series.slice_bytes(0);
    let mut instance = Instance::from_bytes(&bytes).unwrap();
    instance.object.put(DataElement::new(
        Tag(0x0008, 0x0020),
        VR::DA,
        PrimitiveValue::from(date),
    ));
    instance.object.put(DataElement::new(
        Tag(0x0008, 0x0060),
        VR::CS,
        PrimitiveValue::from(modality),
    ));
    let new = NewInstance::new(&instance, series.instance_uid(0), bytes.len()).unwrap();
    index.record(&new).await.unwrap();
}

#[tokio::test]
async fn patients_come_a_page_at_a_time_with_their_totals() {
    for index in common::indexes().await {
        study_of(&index, 101, 7, "20250105", "CT").await;
        study_of(&index, 102, 7, "20260310", "MR").await;
        study_of(&index, 103, 8, "20260101", "CT").await;
        study_of(&index, 104, 9, "20240601", "CR").await;
        let all = PatientQuery {
            limit: 100,
            descending: true,
            ..PatientQuery::default()
        };

        // the latest study first
        let (list, total) = index.worklist_patients(&all).await.unwrap();
        assert_eq!(total, 3);
        let ids: Vec<_> = list
            .iter()
            .map(|p| p.main_tags["PatientID"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["NEMA-7", "NEMA-8", "NEMA-9"]);
        let seven = &list[0];
        assert_eq!((seven.studies, seven.instances), (2, 2));
        assert_eq!(seven.modalities, ["CT", "MR"]);
        assert_eq!(
            (seven.first_study.as_deref(), seven.last_study.as_deref()),
            (Some("20250105"), Some("20260310"))
        );
        assert_eq!(seven.public_id, public_ids::patient("NEMA-7"));

        // by number of studies, a page of one, a word
        let q = PatientQuery {
            sort: PatientSort::Studies,
            limit: 1,
            ..all.clone()
        };
        let (page, total) = index.worklist_patients(&q).await.unwrap();
        assert_eq!(
            (page[0].main_tags["PatientID"].as_str(), total),
            (Some("NEMA-7"), 3)
        );
        let q = PatientQuery {
            offset: 1,
            limit: 1,
            ..all.clone()
        };
        assert_eq!(
            index.worklist_patients(&q).await.unwrap().0[0].main_tags["PatientID"],
            "NEMA-8"
        );
        let q = PatientQuery {
            words: vec!["nema-9".into()],
            ..all.clone()
        };
        let (found, total) = index.worklist_patients(&q).await.unwrap();
        assert_eq!((found.len(), total), (1, 1));
    }
}

#[tokio::test]
async fn patients_are_filtered_by_their_studies_and_by_who_they_are() {
    for index in common::indexes().await {
        // NEMA-7: a CT then an MR; NEMA-8: a CT; NEMA-9: an X-ray
        study_of(&index, 121, 7, "20250105", "CT").await;
        study_of(&index, 122, 7, "20260310", "MR").await;
        study_of(&index, 123, 8, "20260101", "CT").await;
        study_of(&index, 124, 9, "20240601", "CR").await;
        // two of their own, born in 1970
        study(&index, 125, "20260220", "MR LIVER", "M", "MR").await;
        study(&index, 126, "20260221", "CT CHEST", "F", "CT").await;
        let all = PatientQuery {
            limit: 100,
            sort: PatientSort::LastStudy,
            today: "20261228".into(),
            ..PatientQuery::default()
        };
        let found = async |q: PatientQuery| {
            let (list, total) = index.worklist_patients(&q).await.unwrap();
            assert_eq!(list.len() as i64, total);
            let mut ids: Vec<String> = list
                .iter()
                .map(|p| p.main_tags["PatientID"].as_str().unwrap().to_owned())
                .collect();
            ids.sort();
            ids
        };
        assert_eq!(found(all.clone()).await.len(), 5);

        // a modality, one of two, and none has it
        let of = |m: &[&str]| PatientQuery {
            modalities: m.iter().map(|m| m.to_string()).collect(),
            ..all.clone()
        };
        assert_eq!(found(of(&["MR"])).await, ["NEMA-125", "NEMA-7"]);
        assert_eq!(
            found(of(&["MR", "CR"])).await,
            ["NEMA-125", "NEMA-7", "NEMA-9"]
        );
        assert!(found(of(&["US"])).await.is_empty());

        // one study has all that is asked: NEMA-7 had no CT in 2026
        let ct_2026 = PatientQuery {
            from: Some("20260101".into()),
            to: Some("20261231".into()),
            ..of(&["CT"])
        };
        assert_eq!(found(ct_2026.clone()).await, ["NEMA-126", "NEMA-8"]);
        // both ends included, and either open
        let only = |from: Option<&str>, to: Option<&str>| PatientQuery {
            from: from.map(Into::into),
            to: to.map(Into::into),
            ..all.clone()
        };
        assert_eq!(
            found(only(Some("20240601"), Some("20240601"))).await,
            ["NEMA-9"]
        );
        assert_eq!(
            found(only(None, Some("20250105"))).await,
            ["NEMA-7", "NEMA-9"]
        );

        // a patient found by one study still shows what all of theirs hold
        let (list, _) = index
            .worklist_patients(&PatientQuery {
                words: vec!["nema-7".into()],
                ..of(&["MR"])
            })
            .await
            .unwrap();
        assert_eq!((list[0].studies, list[0].instances), (2, 2));
        assert_eq!(list[0].modalities, ["CT", "MR"]);
        assert_eq!(list[0].first_study.as_deref(), Some("20250105"));

        // who they are; ages on the day given: 56 on 28 December 2026, 55 the year before
        let male = PatientQuery {
            sexes: vec!["M".into()],
            words: vec!["nema-12".into()],
            ..all.clone()
        };
        assert_eq!(found(male).await, ["NEMA-125"]);
        let aged = |range, today: &str| PatientQuery {
            ages: vec![range],
            words: vec!["nema-12".into()],
            today: today.into(),
            ..all.clone()
        };
        let both = ["NEMA-125", "NEMA-126"];
        assert_eq!(found(aged((Some(56), Some(56)), "20261228")).await, both);
        assert_eq!(found(aged((Some(55), Some(55)), "20251228")).await, both);
        assert!(found(aged((Some(56), None), "20251228")).await.is_empty());
        // no day to tell them on: no ages, and not a broken query
        assert!(found(aged((None, None), "")).await.is_empty());

        // labels, and what each filter can choose: patients, not studies
        let nine = found_study(&index, "NEMA-9").await;
        index
            .add_label(Level::Study, &nine, "teaching")
            .await
            .unwrap();
        let labelled = PatientQuery {
            labels: vec!["teaching".into()],
            ..all.clone()
        };
        assert_eq!(found(labelled).await, ["NEMA-9"]);
        let f = index.patient_facets(&all).await.unwrap();
        let n = |list: &[(String, i64)], v: &str| {
            list.iter().find(|(k, _)| k == v).map_or(0, |(_, n)| *n)
        };
        assert_eq!(
            (n(&f.modalities, "CT"), n(&f.modalities, "MR")),
            (3, 2),
            "{f:?}"
        );
        assert_eq!(f.sexes.iter().map(|(_, n)| n).sum::<i64>(), 5);
        assert_eq!(f.labels, [("teaching".to_owned(), 1)]);
        assert_eq!(n(&f.dates, "20260310"), 1);
        // its own filter left aside, the others kept
        let f = index.patient_facets(&ct_2026).await.unwrap();
        assert_eq!((n(&f.modalities, "CT"), n(&f.modalities, "MR")), (2, 2));
        assert_eq!(n(&f.dates, "20250105"), 1);
        assert_eq!(n(&f.dates, "20260310"), 0);
    }
}

/// The public ID of the one study of a patient, by Patient ID.
async fn found_study(index: &Index, patient: &str) -> String {
    let q = WorklistQuery {
        patient: Some(public_ids::patient(patient)),
        ..all()
    };
    let (page, total) = index.worklist(&q).await.unwrap();
    assert_eq!(total, 1);
    page[0].public_id.clone()
}

#[tokio::test]
async fn labels_show_on_their_studies_filter_the_list_and_are_counted() {
    for index in common::indexes().await {
        study(&index, 95, "20260110", "CT CHEST", "F", "CT").await;
        study(&index, 96, "20260220", "MR LIVER", "M", "MR").await;
        study(&index, 97, "20260305", "XR HAND", "F", "CR").await;
        let (page, _) = index.worklist(&all()).await.unwrap();
        let id = |d: &str| {
            page.iter()
                .find(|s| s.main_tags["StudyDescription"] == d)
                .unwrap()
                .public_id
                .clone()
        };
        let (liver, chest) = (id("MR LIVER"), id("CT CHEST"));
        for (study, label) in [
            (&liver, "teaching"),
            (&liver, "follow-up"),
            (&chest, "teaching"),
        ] {
            index.add_label(Level::Study, study, label).await.unwrap();
        }
        // a patient's label is not a study's
        index
            .add_label(Level::Patient, &page[0].patient_public_id, "vip")
            .await
            .unwrap();

        let (page, _) = index.worklist(&all()).await.unwrap();
        let labels: Vec<_> = page.iter().map(|s| s.labels.clone()).collect();
        assert_eq!(
            labels,
            [
                vec![],
                vec!["follow-up".to_owned(), "teaching".to_owned()],
                vec!["teaching".to_owned()]
            ]
        );
        // any of the labels asked
        let q = |labels: &[&str]| WorklistQuery {
            labels: labels.iter().map(|l| l.to_string()).collect(),
            ..all()
        };
        assert_eq!(
            descriptions(&index.worklist(&q(&["teaching"])).await.unwrap().0),
            ["MR LIVER", "CT CHEST"]
        );
        assert_eq!(
            descriptions(
                &index
                    .worklist(&q(&["follow-up", "nothing"]))
                    .await
                    .unwrap()
                    .0
            ),
            ["MR LIVER"]
        );
        assert_eq!(index.worklist(&q(&["vip"])).await.unwrap().1, 0);
        assert_eq!(
            index
                .worklist_summary(&q(&["teaching"]))
                .await
                .unwrap()
                .studies,
            2
        );

        let facets = index.worklist_facets(&all()).await.unwrap();
        assert_eq!(
            facets.labels,
            [("follow-up".to_owned(), 1), ("teaching".to_owned(), 2)]
        );
        let facets = index
            .worklist_facets(&WorklistQuery {
                patient: Some(page[2].patient_public_id.clone()),
                ..all()
            })
            .await
            .unwrap();
        assert_eq!(facets.labels, [("teaching".to_owned(), 1)]);
    }
}

async fn record_all(index: &Index, series: &RealSeries) {
    for (slice, bytes) in series.all_bytes().iter().enumerate() {
        let instance = Instance::from_bytes(bytes).unwrap();
        let key = series.instance_uid(slice as u32);
        let new = NewInstance::new(&instance, key, bytes.len()).unwrap();
        index.record(&new).await.unwrap();
    }
}

/// Every study of the list as its row says, beside what its series and instances count.
async fn rows_match_children(index: &Index) {
    let (page, _) = index.worklist(&all()).await.unwrap();
    for study in page {
        let series = index.rest_study_series(&study.public_id).await.unwrap();
        let instances: usize = series.iter().map(|s| s.instances.len()).sum();
        let mut modalities: Vec<String> = series
            .iter()
            .filter_map(|s| s.main_tags["Modality"].as_str().map(str::to_owned))
            .collect();
        modalities.sort();
        modalities.dedup();
        assert_eq!(study.series, series.len() as i64, "{}", study.public_id);
        assert_eq!(study.instances, instances as i64, "{}", study.public_id);
        assert_eq!(study.modalities, modalities, "{}", study.public_id);
        assert!(study.last_ms.is_some(), "{}", study.public_id);
        let stats = index
            .study_statistics(&study.public_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (stats.series, stats.instances),
            (study.series, study.instances)
        );
    }
}

/// The counts kept on a study's row follow what arrives and what is deleted, and the list
/// sorts on them.
#[tokio::test]
async fn a_study_s_counts_on_its_row_follow_its_images() {
    for index in common::indexes().await {
        let record = async |series: &RealSeries| record_all(&index, series).await;
        // study 61: series 61 (4 slices) and 62 (2); study 63: series 63 (1)
        let big = RealSeries::new(61, 4);
        let second = RealSeries::new(62, 2).in_study(61, 4);
        let small = RealSeries::new(63, 1);
        record(&big).await;
        record(&second).await;
        record(&small).await;
        rows_match_children(&index).await;
        let (page, _) = index.worklist(&all()).await.unwrap();
        let counts: Vec<(i64, i64)> = page.iter().map(|s| (s.series, s.instances)).collect();
        assert!(
            counts.contains(&(2, 6)) && counts.contains(&(1, 1)),
            "{counts:?}"
        );

        // the same image again replaces it: no image more
        record(&small).await;
        rows_match_children(&index).await;

        // sorted on the row: most images first
        let by_images = WorklistQuery {
            sort: WorklistSort::Instances,
            ..all()
        };
        let (sorted, _) = index.worklist(&by_images).await.unwrap();
        assert_eq!(sorted[0].instances, 6);

        // an image deleted, then a whole series
        let p = big.patient_id();
        let one = public_ids::instance(
            &p,
            &big.study_uid(),
            &big.series_uid(),
            &big.instance_uid(0),
        );
        index.delete(Level::Instance, &one).await.unwrap().unwrap();
        rows_match_children(&index).await;
        let series = public_ids::series(&p, &big.study_uid(), &second.series_uid());
        index.delete(Level::Series, &series).await.unwrap().unwrap();
        rows_match_children(&index).await;
        let (sorted, _) = index.worklist(&by_images).await.unwrap();
        assert_eq!(
            sorted
                .iter()
                .map(|s| (s.series, s.instances))
                .collect::<Vec<_>>(),
            [(1, 3), (1, 1)]
        );
    }
}
