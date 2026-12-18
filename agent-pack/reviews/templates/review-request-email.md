---
template: review-request-email
channel: email
compliance: ftc-16-cfr-465-neutral
---

# How did your order turn out?

Hi {{ customer_first_name }},

Thank you for shopping with {{ brand_name }}. We would appreciate your honest feedback on the items from order {{ order_number }} — whether it is 1 star or 5 stars, every genuine review helps other shoppers decide.

{% for item in line_items %}
- **{{ item.title }}**: [Share your honest review]({{ item.review_url }})
{% endfor %}

{% if incentive_program.enabled %}
_{{ incentive_program.disclosure_text }}_
{% endif %}

---
{{ sender_name }}
{{ postal_address }}
[Unsubscribe from review requests]({{ unsubscribe_url }})
