import { redirect } from "next/navigation";

const BarberShopRoot = async (props: { params: Promise<{ shopId: string }> }) => {
  const params = await props.params;
  redirect(`/barber/${params.shopId}/dashboard`);
};

export default BarberShopRoot;
