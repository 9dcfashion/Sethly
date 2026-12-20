import { notFound, redirect } from "next/navigation";
import { RecipeEditor } from "@/components/recipes/recipe-editor";
import { VegMark } from "@/components/restaurant/veg-mark";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { param, type SearchParams } from "@/lib/list";
import { loadRecipeEditor } from "@/lib/recipes/queries";
import { uuid } from "@/lib/validation/common";

export const metadata = { title: "Recipe" };

export default async function RecipePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const ctx = await requirePage("menu.manage");
  // Dishes and stock items are products rows: reading them needs products.view.
  if (!ctx.can("products.view")) redirect("/app/no-access");
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const sp = await searchParams;

  const showCost = ctx.can("products.view_cost");
  const data = await loadRecipeEditor(ctx, id, { showCost });
  if (!data) notFound();
  // A size's recipe is edited on its main dish, with that size open.
  if ("sizeOf" in data) redirect(`/app/menu/${data.sizeOf}/recipe?size=${id}`);

  return (
    <div className="max-w-3xl">
      <PageHeader
        title={
          <span className="flex items-center gap-2">
            <VegMark type={data.dish.food_type} size="md" />
            <span className="truncate">Recipe · {data.dish.name}</span>
          </span>
        }
        backHref={data.dish.is_menu_item === false ? `/app/products/${data.dish.id}` : `/app/menu/${data.dish.id}`}
        description={
          data.dish.is_menu_item === false
            ? "What goes into one of these when you make or re-pack it. \"Made today\" takes these out of stock."
            : data.dish.has_sizes
              ? "What goes into one portion. Give a size its own recipe, or let it use the one for every size."
              : "What goes into one portion. Every sale takes these out of stock."
        }
      />
      <RecipeEditor
        dishName={data.dish.name}
        hasSizes={data.dish.has_sizes}
        targets={data.targets}
        recipes={data.recipes}
        ingredients={data.ingredients}
        initialTarget={param(sp, "size")}
        showCost={showCost}
        canCreateIngredient={ctx.can("products.manage")}
        madeItem={data.dish.is_menu_item === false}
      />
    </div>
  );
}
