mod common;

use pacs_index::{Error, StoredWindowPreset};

fn preset(
    id: &str,
    owner: Option<&str>,
    label: &str,
    width: f64,
    center: f64,
) -> StoredWindowPreset {
    StoredWindowPreset {
        id: id.into(),
        owner: owner.map(Into::into),
        label: label.into(),
        modality: None,
        width,
        center,
    }
}

fn labels(list: &[StoredWindowPreset]) -> Vec<&str> {
    list.iter().map(|p| p.label.as_str()).collect()
}

#[tokio::test]
async fn the_defaults_start_as_the_viewers_five() {
    for index in common::indexes().await {
        let defaults = index.window_presets(None).await.unwrap();
        assert_eq!(
            labels(&defaults),
            ["Soft tissue", "Liver", "Lung", "Bone", "Brain"]
        );
        assert_eq!((defaults[2].width, defaults[2].center), (1500.0, -600.0));
        assert!(defaults.iter().all(|p| p.owner.is_none()));
        // Hounsfield units: for a CT, not an MR
        assert!(defaults.iter().all(|p| p.modality.as_deref() == Some("CT")));
    }
}

#[tokio::test]
async fn a_users_presets_are_their_own() {
    for index in common::indexes().await {
        index
            .add_window_preset(&preset("p1", Some("ann"), "Portal", 350.0, 90.5), 50)
            .await
            .unwrap();
        index
            .add_window_preset(&preset("p2", Some("ann"), "Arterial", 500.0, 120.0), 50)
            .await
            .unwrap();
        let mine = index.window_presets(Some("ann")).await.unwrap();
        assert_eq!(labels(&mine), ["Portal", "Arterial"]);
        assert_eq!(mine[0].center, 90.5);
        assert!(index.window_presets(Some("bob")).await.unwrap().is_empty());
        assert_eq!(index.window_presets(None).await.unwrap().len(), 5);

        // another user, or the defaults, cannot reach them
        let mut theirs = preset("p1", Some("bob"), "X", 1.0, 0.0);
        assert!(!index.change_window_preset(&theirs).await.unwrap());
        assert!(!index.delete_window_preset(Some("bob"), "p1").await.unwrap());
        assert!(!index.delete_window_preset(None, "p1").await.unwrap());

        theirs.owner = Some("ann".into());
        assert!(index.change_window_preset(&theirs).await.unwrap());
        assert_eq!(
            labels(&index.window_presets(Some("ann")).await.unwrap()),
            ["X", "Arterial"]
        );
        assert!(index.delete_window_preset(Some("ann"), "p1").await.unwrap());
        assert_eq!(
            labels(&index.window_presets(Some("ann")).await.unwrap()),
            ["Arterial"]
        );
    }
}

#[tokio::test]
async fn a_name_is_once_in_a_list_whatever_its_case() {
    for index in common::indexes().await {
        let for_ct = |mut p: StoredWindowPreset| {
            p.modality = Some("CT".into());
            p
        };
        let taken = index
            .add_window_preset(&for_ct(preset("d", None, "LIVER", 100.0, 0.0)), 50)
            .await;
        assert!(matches!(taken, Err(Error::Conflict(_))), "{taken:?}");
        // in a user's list it is free
        index
            .add_window_preset(&preset("u", Some("ann"), "liver", 100.0, 0.0), 50)
            .await
            .unwrap();
        // renaming onto another's name is refused; keeping one's own is not
        let onto = index
            .change_window_preset(&for_ct(preset("default-bone", None, "lung", 1.0, 0.0)))
            .await;
        assert!(matches!(onto, Err(Error::Conflict(_))), "{onto:?}");
        assert!(
            index
                .change_window_preset(&for_ct(preset("default-bone", None, "BONE", 2000.0, 300.0)))
                .await
                .unwrap()
        );
    }
}

#[tokio::test]
async fn a_preset_is_for_one_modality_or_every_one() {
    for index in common::indexes().await {
        let brain = |id: &str, modality: Option<&str>| StoredWindowPreset {
            modality: modality.map(Into::into),
            ..preset(id, None, "Brain", 600.0, 300.0)
        };
        // the CT default has the name for a CT only
        index
            .add_window_preset(&brain("mr", Some("MR")), 50)
            .await
            .unwrap();
        index
            .add_window_preset(&brain("any", None), 50)
            .await
            .unwrap();
        let again = index.add_window_preset(&brain("mr2", Some("MR")), 50).await;
        assert!(matches!(again, Err(Error::Conflict(_))), "{again:?}");
        let list = index.window_presets(None).await.unwrap();
        let of = |id: &str| list.iter().find(|p| p.id == id).unwrap().modality.clone();
        assert_eq!((of("mr"), of("any")), (Some("MR".into()), None));
        // changed onto a modality that has the name is refused, onto a free one is not
        let onto = index.change_window_preset(&brain("any", Some("CT"))).await;
        assert!(matches!(onto, Err(Error::Conflict(_))), "{onto:?}");
        assert!(
            index
                .change_window_preset(&brain("any", Some("PT")))
                .await
                .unwrap()
        );
    }
}

#[tokio::test]
async fn a_list_is_capped() {
    for index in common::indexes().await {
        for i in 0..2 {
            index
                .add_window_preset(
                    &preset(&format!("p{i}"), Some("ann"), &format!("P{i}"), 10.0, 0.0),
                    2,
                )
                .await
                .unwrap();
        }
        let over = index
            .add_window_preset(&preset("p2", Some("ann"), "P2", 10.0, 0.0), 2)
            .await;
        assert!(matches!(over, Err(Error::Conflict(_))), "{over:?}");
    }
}

#[tokio::test]
async fn a_list_is_put_in_order() {
    for index in common::indexes().await {
        let ids: Vec<String> = index
            .window_presets(None)
            .await
            .unwrap()
            .into_iter()
            .map(|p| p.id)
            .collect();
        let mut wanted = ids.clone();
        wanted.reverse();
        index.order_window_presets(None, &wanted).await.unwrap();
        let now: Vec<String> = index
            .window_presets(None)
            .await
            .unwrap()
            .into_iter()
            .map(|p| p.id)
            .collect();
        assert_eq!(now, wanted);
        // a new one goes at the end
        index
            .add_window_preset(&preset("new", None, "Abdomen", 350.0, 50.0), 50)
            .await
            .unwrap();
        assert_eq!(
            index.window_presets(None).await.unwrap().last().unwrap().id,
            "new"
        );

        // missing one, twice one, or one of another list: refused, the order kept
        let all: Vec<String> = index
            .window_presets(None)
            .await
            .unwrap()
            .into_iter()
            .map(|p| p.id)
            .collect();
        for bad in [
            all[..all.len() - 1].to_vec(),
            [all[..all.len() - 1].to_vec(), vec![all[0].clone()]].concat(),
            [all[..all.len() - 1].to_vec(), vec!["elsewhere".into()]].concat(),
        ] {
            let got = index.order_window_presets(None, &bad).await;
            assert!(matches!(got, Err(Error::Conflict(_))), "{bad:?}: {got:?}");
        }
        let after: Vec<String> = index
            .window_presets(None)
            .await
            .unwrap()
            .into_iter()
            .map(|p| p.id)
            .collect();
        assert_eq!(after, all);
    }
}
