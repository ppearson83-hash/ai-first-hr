-- 0202: the People lane now has profile.update and emergency_contact.add, so the two UK default new-joiner steps
-- already in organisations' journeys point at them, as new journeys do. Only steps still without an action change.
update journey_step set action = '{"command": "profile.update"}'::jsonb
 where action is null and assignee = 'new_joiner' and title = 'Check your personal details';
update journey_step set action = '{"command": "emergency_contact.add"}'::jsonb
 where action is null and assignee = 'new_joiner' and title = 'Add an emergency contact';
