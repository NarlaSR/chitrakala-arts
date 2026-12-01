BEGIN READ ONLY;
-- READ-ONLY flags about public About/Contact/site content (no text, e-mail address, phone number or address is selected, only yes/no flags).
SELECT (SELECT coalesce(phone, '') ~ '555' FROM contact WHERE id = 1) AS phone_looks_like_a_placeholder_555,
       (SELECT coalesce(address_street, '') ILIKE '%art street%' OR coalesce(address_city, '') ILIKE '%your city%' FROM contact WHERE id = 1) AS address_looks_like_a_placeholder,
       (SELECT show_address FROM contact WHERE id = 1) AS address_is_shown_publicly,
       (SELECT show_hours FROM contact WHERE id = 1) AS hours_are_shown_publicly,
       (SELECT coalesce(phone, '') <> '' FROM contact WHERE id = 1) AS phone_is_shown_publicly_when_set,
       (SELECT show_social FROM contact WHERE id = 1) AS social_links_shown,
       (SELECT coalesce(social_instagram, '') <> '' OR coalesce(social_facebook, '') <> '' OR coalesce(social_pinterest, '') <> '' OR coalesce(social_twitter, '') <> '' FROM contact WHERE id = 1) AS has_social_links,
       (SELECT array_length(emails, 1) FROM contact WHERE id = 1) AS contact_email_count,
       (SELECT story_image LIKE '%chitrakalaarts-production%' FROM about WHERE id = 1) AS about_image_points_at_production_host,
       (SELECT (SELECT count(*) FROM art_forms)) AS art_forms,
       (SELECT coalesce(site_name, '') <> '' FROM settings WHERE id = 1) AS site_name_set;
ROLLBACK;
